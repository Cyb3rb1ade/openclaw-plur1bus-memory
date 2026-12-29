"""Discriminate native and migrated private memory types before ranking or mirroring."""


def memory_card(row):
    """Keep old schemas while excluding non-memory rows from both graph writers."""
    return row.get("memoryKind") in (None, "", "memory") and row.get("sourceRole") != "wiki"


def memory_clause(columns):
    """Filter before the ANN limit as well as on each returned candidate."""
    where = ""
    if "memoryKind" in columns:
        where += " AND (memoryKind IS NULL OR memoryKind IN ('', 'memory'))"
    if "sourceRole" in columns:
        where += " AND (sourceRole IS NULL OR sourceRole != 'wiki')"
    return where


def wiki_entry(row):
    """Either native source role or explicit imported kind requires the Wiki permission."""
    return row.get("memoryKind") == "wiki" or row.get("sourceRole") == "wiki"


def exclude_wiki(columns):
    """Leave dream and other existing recall kinds alone."""
    return "".join(f" AND ({name} IS NULL OR {name} != 'wiki')"
                   for name in ("memoryKind", "sourceRole") if name in columns)
