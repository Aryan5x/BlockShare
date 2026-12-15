"""Use-cases of BlockShare, shared by the web UI and the REST API.

    upload -> chunk + hash -> place & replicate on nodes -> Merkle root
           -> manifest blob -> coordinator.register_file (DB row or smart contract)
"""
from __future__ import annotations

import json
import mimetypes
import time
from contextlib import nullcontext

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import transaction
from django.utils import timezone

from accounts.wallet import ensure_wallet
from coordination import get_coordinator
from coordination.base import PERM_NONE, PERM_OWNER, PERM_READ, PERM_WRITE, CoordinationError
from coordination.merkle import merkle_proof, merkle_root
from storage.controller import StorageController, StorageError

from .models import Chunk, FileVersion, SharingActivity, StoredFile, Transfer


class ServiceError(Exception):
    pass


def _check_size(uploaded):
    limit = settings.BLOCKSHARE_MAX_UPLOAD_MB * 1024 * 1024
    if uploaded.size > limit:
        raise ServiceError(f"File is larger than the {settings.BLOCKSHARE_MAX_UPLOAD_MB} MB limit of this deployment.")


def _store(file: StoredFile, number: int, uploaded, ctrl: StorageController):
    """Chunk, distribute and describe one version. Returns (upload_result, root, manifest_hash)."""
    uploaded.seek(0)
    result = ctrl.upload(uploaded)
    leaves = [c.sha256 for c in result.chunks]
    root = merkle_root(leaves)
    nodes = ctrl.nodes
    manifest = {
        "format": "blockshare-manifest/1",
        "file_id": file.ensure_chain_id(),
        "name": file.name,
        "version": number,
        "size": result.size,
        "chunk_size": ctrl.chunk_size,
        "merkle_root": root,
        "chunks": [
            {"index": c.index, "sha256": c.sha256, "size": c.size,
             "nodes": [nodes[n].endpoint for n in c.nodes if n in nodes]}
            for c in result.chunks
        ],
    }
    manifest_hash, _ = ctrl.store_blob(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode())
    return result, root, manifest_hash


def _log_transfer(user, file, number, direction, mode, start, result=None, ctrl=None, status="ok", error="",
                  size=0, chunks=0):
    return Transfer.objects.create(
        user=user, file=file, version_number=number, direction=direction, mode=mode, status=status,
        bytes=result.size if result else size, chunks=len(result.chunks) if result else chunks,
        deduplicated=result.deduplicated if result else 0,
        duration_ms=round((time.perf_counter() - start) * 1000, 2),
        detail=ctrl.log.items[-500:] if ctrl else [], error=error,
    )


def upload_file(user, uploaded, comment: str = "") -> StoredFile:
    _check_size(uploaded)
    coord = get_coordinator()  # fail fast if the chosen coordinator is unavailable
    ensure_wallet(user)
    start = time.perf_counter()
    ctrl = StorageController()
    file = StoredFile(name=uploaded.name[:255], owner=user, coordinator=coord.mode,
                      mime_type=uploaded.content_type or mimetypes.guess_type(uploaded.name)[0] or "")
    try:
        result, root, manifest_hash = _store(file, 1, uploaded, ctrl)
    except StorageError as exc:
        _log_transfer(user, None, 1, Transfer.UPLOAD, coord.mode, start, ctrl=ctrl, status="failed", error=str(exc))
        raise ServiceError(str(exc)) from exc

    with transaction.atomic():
        file.latest_version = 1
        file.save()
        version = FileVersion.objects.create(
            file=file, number=1, size=result.size, chunk_size=ctrl.chunk_size, chunk_count=len(result.chunks),
            merkle_root=root, manifest_hash=manifest_hash, author=user, comment=comment[:200],
        )
        Chunk.objects.bulk_create([Chunk(version=version, index=c.index, sha256=c.sha256, size=c.size)
                                   for c in result.chunks])
    try:
        coord.register_file(user, file, version)
    except CoordinationError:
        file.delete()  # orphaned chunks are removed by garbage collection
        raise
    _log_transfer(user, file, 1, Transfer.UPLOAD, coord.mode, start, result, ctrl,
                  status="partial" if result.under_replicated else "ok")
    return file


def upload_version(user, file: StoredFile, uploaded, comment: str = "") -> FileVersion:
    _check_size(uploaded)
    # Reload stale callers without holding a database transaction during network I/O.
    file.refresh_from_db()
    coord = get_coordinator()
    coord.require(user, file, PERM_WRITE)
    start = time.perf_counter()
    ctrl = StorageController()
    number = file.latest_version + 1
    try:
        result, root, manifest_hash = _store(file, number, uploaded, ctrl)
    except StorageError as exc:
        _log_transfer(user, file, number, Transfer.UPLOAD, coord.mode, start, ctrl=ctrl, status="failed",
                      error=str(exc))
        raise ServiceError(str(exc)) from exc
    with transaction.atomic():
        version = FileVersion.objects.create(
            file=file, number=number, size=result.size, chunk_size=ctrl.chunk_size,
            chunk_count=len(result.chunks), merkle_root=root, manifest_hash=manifest_hash,
            author=user, comment=comment[:200],
        )
        Chunk.objects.bulk_create([Chunk(version=version, index=c.index, sha256=c.sha256, size=c.size)
                                   for c in result.chunks])
    try:
        coord.add_version(user, file, version)
    except CoordinationError:
        version.delete()
        raise
    file.latest_version = number
    file.save(update_fields=["latest_version", "updated_at"])
    _log_transfer(user, file, number, Transfer.UPLOAD, coord.mode, start, result, ctrl,
                  status="partial" if result.under_replicated else "ok")
    return version


def restore_version(user, file: StoredFile, source_number: int) -> FileVersion:
    """Append an older version's content without re-uploading its stored chunks."""
    file.refresh_from_db()
    coord = get_coordinator()
    coord.require(user, file, PERM_OWNER)
    if not isinstance(source_number, int) or isinstance(source_number, bool) or source_number < 1:
        raise ServiceError("Choose a valid version to restore.")
    source = get_version(file, source_number)
    if source.number == file.latest_version:
        raise ServiceError("This version is already the latest version.")

    chunks = list(source.chunks.all())
    root = merkle_root([c.sha256 for c in chunks])
    if root != source.merkle_root or root != coord.registered_root(file, source.number):
        raise ServiceError("Integrity violation: the source version does not match its registered Merkle root.")
    ctrl = StorageController()
    locations = ctrl.locations([c.sha256 for c in chunks])
    number = file.latest_version + 1
    # A new manifest describes the new version; only the content chunks are reused.
    manifest = {
        "format": "blockshare-manifest/1", "file_id": file.ensure_chain_id(), "name": file.name,
        "version": number, "size": source.size, "chunk_size": source.chunk_size, "merkle_root": root,
        "chunks": [{"index": c.index, "sha256": c.sha256, "size": c.size,
                    "nodes": [n.endpoint for n in locations[c.sha256]]} for c in chunks],
    }
    try:
        # Do not make unavailable content current. Fetch verifies hashes and can repair replicas.
        for chunk in chunks:
            ctrl.fetch(chunk.sha256, locations[chunk.sha256], chunk.index)
        manifest_hash, _ = ctrl.store_blob(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode())
    except StorageError as exc:
        raise ServiceError(str(exc)) from exc

    # Keep storage location records outside this short metadata transaction, so
    # failed restores leave their manifest tracked for garbage collection.
    with transaction.atomic():
        version = FileVersion.objects.create(
            file=file, number=number, size=source.size, chunk_size=source.chunk_size, chunk_count=len(chunks),
            merkle_root=root, manifest_hash=manifest_hash, author=user, comment=f"Restored from v{source.number}",
        )
        Chunk.objects.bulk_create([Chunk(version=version, index=c.index, sha256=c.sha256, size=c.size) for c in chunks])
    try:
        coord.add_version(user, file, version)
    except CoordinationError:
        version.delete()
        raise
    file.latest_version = number
    file.save(update_fields=["latest_version", "updated_at"])
    return version


def _parse_version_number(value: object) -> int:
    """Request values arrive as strings or arbitrary JSON, so check them before they reach the ORM."""
    if isinstance(value, str) and value.isascii() and value.isdigit():
        try:
            value = int(value)
        except ValueError:  # Python refuses to convert extremely long digit strings
            raise ServiceError("Unknown version") from None
    if not isinstance(value, int) or isinstance(value, bool) or value < 1:
        raise ServiceError("Unknown version")
    return value


def get_version(file: StoredFile, number: int | str | None) -> FileVersion:
    number = file.latest_version if number is None else _parse_version_number(number)
    version = file.versions.filter(number=number).first()
    if version is None:
        raise ServiceError("Unknown version")
    return version


def open_download(user, file: StoredFile, number: int | None = None, *, log_transfer=True, window=None):
    """Authorize, check the manifest against the registered root, and return a byte generator."""
    coord = get_coordinator()
    coord.require(user, file, PERM_READ)
    version = get_version(file, number)
    chunks = list(version.chunks.values_list("index", "sha256"))
    computed = merkle_root([sha for _, sha in chunks])
    registered = coord.registered_root(file, version.number)
    if computed != registered:
        raise ServiceError("Integrity violation: the chunk manifest does not match the registered Merkle root.")
    ctrl = StorageController()

    def stream():
        start = time.perf_counter()
        sent, status, error = 0, "ok", ""
        source = ctrl.iter_chunks(chunks, window=window)
        try:
            for data in source:
                sent += len(data)
                yield data
        except StorageError as exc:
            status, error = "failed", str(exc)
            raise
        except GeneratorExit:
            status = "aborted"
            raise
        finally:
            source.close()
            if log_transfer:
                _log_transfer(user, file, version.number, Transfer.DOWNLOAD, coord.mode, start, ctrl=ctrl,
                              status=status, error=error, size=sent, chunks=len(chunks))

    return version, stream(), {"root": registered, "source": coord.source, "mode": coord.mode}


def read_all(user, file, number=None) -> bytes:
    _, gen, _ = open_download(user, file, number)
    return b"".join(gen)


def verify_file(user, file: StoredFile, number: int | None = None) -> dict:
    """Deep integrity check of every replica, compared against the coordinator's registered root."""
    coord = get_coordinator()
    coord.require(user, file, PERM_READ)
    version = get_version(file, number)
    start = time.perf_counter()
    ctrl = StorageController()
    chunks = list(version.chunks.values_list("index", "sha256"))
    rows = ctrl.deep_verify(chunks)
    expected = [sha for _, sha in chunks]

    served = []
    for row in rows:
        present = [r for r in row["replicas"] if r["actual"]]
        served.append(present[0]["actual"] if present else row["expected"])
        row["healthy"] = any(r["state"] == "ok" for r in row["replicas"])
        row["status"] = "ok" if all(r["state"] == "ok" for r in row["replicas"]) and row["replicas"] else (
            "degraded" if row["healthy"] else "lost")
    served_root = merkle_root(served)
    registered = coord.registered_root(file, version.number)

    on_chain = None
    if coord.mode == "blockchain":
        on_chain = {"root_valid": coord.verify_root(file, version.number, served_root), "chunks": []}
        for i, row in enumerate(rows[:64]):
            leaf = served[i]
            on_chain["chunks"].append(bool(coord.verify_chunk(file, version.number, leaf, merkle_proof(served, i))))
        for i, ok in enumerate(on_chain["chunks"]):
            rows[i]["proof_valid"] = ok

    _log_transfer(user, file, version.number, Transfer.VERIFY, coord.mode, start, ctrl=ctrl,
                  size=sum(c.size for c in version.chunks.all()), chunks=len(chunks))
    return {
        "file": file, "version": version, "mode": coord.mode, "source": coord.source,
        "registered_root": registered, "served_root": served_root,
        "expected_root": merkle_root(expected),
        "status": "VALID" if served_root == registered else "MODIFIED",
        "recoverable": all(r["healthy"] for r in rows),
        "rows": rows, "on_chain": on_chain, "checked_at": timezone.now(),
    }


def find_user(username: str):
    user = get_user_model().objects.filter(username__iexact=username.strip()).first()
    if user is None:
        raise ServiceError(f"No user called '{username}'.")
    return user


def share(owner, file, username: str, permission: str, expires_at=None):
    if permission not in (PERM_READ, PERM_WRITE):
        raise ServiceError("Permission must be read or write.")
    if expires_at is not None and expires_at <= timezone.now():
        raise ServiceError("The expiry must be in the future.")
    return _change_access(owner, file, find_user(username), permission, expires_at)


def revoke(owner, file, username: str):
    _change_access(owner, file, find_user(username), PERM_NONE)


def _change_access(owner, file, target, permission, expires_at=None):
    coord = get_coordinator()
    # Local changes and their event commit together. Never hold a DB transaction
    # open over a coordinator's remote calls.
    conventional = coord.mode == "conventional"
    with transaction.atomic() if conventional else nullcontext():
        if conventional:
            file = StoredFile.objects.select_for_update().select_related("owner").get(pk=file.pk)
        coord.require(owner, file, PERM_OWNER)
        previous = coord.check_permission(target, file)
        if permission == PERM_NONE:
            result = coord.revoke_access(owner, file, target)
            action = SharingActivity.Action.REVOKED
        else:
            result = coord.share_file(owner, file, target, permission, expires_at)
            action = SharingActivity.Action.SHARED if previous == PERM_NONE else SharingActivity.Action.CHANGED
        if previous != permission:
            SharingActivity.objects.create(
                file=file, actor=owner, target=target, actor_name=owner.get_username(),
                target_name=target.get_username(), action=action,
                previous_permission=previous, permission=permission,
            )
        return result


def sharing_activity(owner, file):
    """Only the current owner can read the history of access changes."""
    get_coordinator().require(owner, file, PERM_OWNER)
    return file.sharing_activity.all()


def transfer_ownership(owner, file, username: str):
    get_coordinator().transfer_ownership(owner, file, find_user(username))


def rename(owner, file, name: str) -> StoredFile:
    """The owner may rename a file. The name is metadata on the control plane,
    so it goes through the coordinator (a signed `renameFile` tx in blockchain mode)."""
    name = (name or "").strip()
    if not name:
        raise ServiceError("The file name cannot be empty.")
    if len(name) > 255:
        raise ServiceError("The file name is too long (max 255 characters).")
    if "/" in name or "\\" in name or name in (".", ".."):
        raise ServiceError("The file name cannot contain path separators.")
    if name == file.name:
        raise ServiceError("The file is already called that.")
    get_coordinator().rename_file(owner, file, name)
    return file


def delete(owner, file):
    get_coordinator().delete_file(owner, file)


def accessible_file(user, file_id) -> tuple[StoredFile, str]:
    file = StoredFile.objects.filter(pk=file_id, deleted=False).select_related("owner").first()
    if file is None:
        raise ServiceError("File not found.")
    perm = get_coordinator().check_permission(user, file)
    if perm == "none":
        raise ServiceError("File not found or access denied.")
    return file, perm


__all__ = ["ServiceError", "PERM_OWNER"]
