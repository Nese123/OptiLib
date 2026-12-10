"""Read scoring provenance without requiring migration of legacy databases."""

import json
import re
import sqlite3
from contextlib import closing
from pathlib import Path


def get_selectivity_provenance(conn):
    """Return active scoring metadata; an unversioned table remains legacy."""
    legacy = {
        "scoring_version": "legacy_argpartition_v1",
        "build_id": "legacy-unversioned",
        "h": 5,
        "storage_decimals": 4,
    }
    exists = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' "
        "AND name='optilib_selectivity_metadata'"
    ).fetchone()
    if not exists:
        return legacy
    row = conn.execute(
        "SELECT value FROM optilib_selectivity_metadata WHERE key='provenance'"
    ).fetchone()
    if row is None:
        return legacy
    provenance = json.loads(row[0])
    if not isinstance(provenance, dict) or not {
        "scoring_version", "build_id", "h", "storage_decimals",
    }.issubset(provenance):
        raise ValueError("Invalid ChEMBL selectivity provenance")
    return provenance


_RELEASE_CACHE = {}


def chembl_release(path):
    """Return the ChEMBL release number (e.g. '37') for display, or None.

    ChEMBL asks that its release number is shown wherever its data is used.
    Reads the database's own ``version`` table, falling back to the file name
    (chembl_37.db); cached per file so pages never wait on the database.
    """
    path = Path(path)
    try:
        key = (str(path), path.stat().st_mtime_ns)
    except OSError:
        key = (str(path), None)
    if key in _RELEASE_CACHE:
        return _RELEASE_CACHE[key]
    release = None
    if key[1] is not None:
        try:
            with closing(sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)) as conn:
                for (name,) in conn.execute("SELECT name FROM version WHERE name LIKE 'ChEMBL\\_%' ESCAPE '\\'"):
                    match = re.fullmatch(r'ChEMBL_(\d+)', name or '')
                    if match:
                        release = match.group(1)
                        break
        except sqlite3.Error:
            pass
    if release is None:
        match = re.fullmatch(r'chembl_(\d+)\.db', path.name, re.IGNORECASE)
        release = match.group(1) if match else None
    _RELEASE_CACHE[key] = release
    return release
