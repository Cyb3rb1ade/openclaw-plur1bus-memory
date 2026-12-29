"""Choose the current revision on authorized reads only. Never disambiguate writes."""
from __future__ import annotations

import math
from collections.abc import Mapping

from .valid_time import normalize_timestamp


VERSION_FIELDS = ("lastDynamicsAt", "lastStrengthenedAt", "updatedAt", "createdAt", "retrievalCount")


def _version(row):
    count = row.get("retrievalCount")
    if type(count) not in (int, float) or not math.isfinite(count):
        count = 0
    return (*(normalize_timestamp(row.get(k)) for k in VERSION_FIELDS[:-1]), count)


def newest_rows(rows, usable=None):
    """Prefer an eligible row, then the first differing write stamp, then the first tie."""
    chosen = {}
    for index, row in enumerate(rows):
        if not isinstance(row, Mapping) or not row.get("id"):
            continue
        key = (row.get("_namespace"), row.get("agentId"), row.get("scopeKey"), row["id"])
        previous = chosen.get(key)
        if previous is not None:
            prior = rows[previous]
            if usable:
                active, was_active = bool(usable(row)), bool(usable(prior))
                if active != was_active:
                    if active:
                        chosen[key] = index
                    continue
            if _version(row) <= _version(prior):
                continue
        chosen[key] = index
    if len(chosen) == len(rows):
        return rows
    retained = set(chosen.values())
    return [row for i, row in enumerate(rows) if i in retained or not row.get("id")]


def search_unique_page(read, limit, usable=None):
    """Only widen a full read when duplicate IDs actually displaced candidates."""
    size = max(2, limit)
    ceiling = min(4096, max(64, 4 * size))
    while True:
        batch = read(size)
        winners = newest_rows(batch, usable)
        if len(batch) < size or len(winners) >= limit or size >= ceiling:
            return winners[:limit]
        size = min(ceiling, size * 2)


def authorized_page(table, predicate, match, columns, offset, limit):
    """Select unique dashboard offsets before literal search, never fetching hidden text.

    The index read projects only version evidence and an optional literal-match bit.
    The content read is scoped again and pinned to the selected physical rows. Read
    neither vectors nor personal metadata, including on pages with duplicates.
    """
    names = set(table.schema.names)
    projection = {key: key for key in ("id", *VERSION_FIELDS) if key in names}
    if match:
        projection["_matched"] = match
    version = table.version
    import pyarrow.compute as pc
    # Work column-wise. Even in a large store, only actual twins and the
    # requested page become Python objects. A winner can be past the last
    # permitted UI offset, and only an obsolete copy might match the query.
    index = (table.search().where(predicate).select(projection).with_row_id(True)
             .limit(None).to_arrow())
    counts = pc.value_counts(index.column("id"))
    twins = counts.field("values").filter(pc.greater(counts.field("counts"), 1))
    if len(twins):
        duplicated = pc.is_in(index.column("id"), value_set=twins)
        copies = index.filter(duplicated).to_pylist()
        import pyarrow as pa
        chosen = pa.array([row["_rowid"] for row in newest_rows(copies)], type=index.schema.field("_rowid").type)
        index = index.filter(pc.or_(pc.invert(duplicated), pc.is_in(index.column("_rowid"), value_set=chosen)))
    if match:
        index = index.filter(index.column("_matched"))
    addresses = index.column("_rowid").slice(offset, limit + 1).to_pylist()
    if not addresses:
        return []
    if any(type(key) is not int or key < 0 for key in addresses):
        raise ValueError("invalid physical memory location")
    where = f"({predicate}) AND _rowid IN ({','.join(map(str, addresses))})"
    if match:
        where += f" AND ({match})"
    rows = table.search().where(where).select(columns).with_row_id(True).limit(limit + 1).to_list()
    by_id = {row["_rowid"]: row for row in rows}
    if table.version != version or set(addresses) != set(by_id):
        raise RuntimeError("memory listing changed; refresh the page")
    return [by_id[key] for key in addresses]
