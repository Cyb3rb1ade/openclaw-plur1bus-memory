"""A complete JSON value is not proof that its terminal line was committed."""

import json

import pytest

from plur1bus_hermes.critical_delivery import read_critical_journal
from plur1bus_hermes.domain import Plur1busDomain
from plur1bus_hermes.dream_records import read_records
from plur1bus_hermes.reminder_store import proposal_rows


@pytest.mark.parametrize("journal", ["critical", "dream", "reminder"])
@pytest.mark.parametrize("ending", [b"\n", b"\r\n", b"\r", b""], ids=["lf", "crlf", "cr-only", "missing"])
def test_journal_requires_physical_lf_across_platforms(tmp_path, journal, ending):
    domain = Plur1busDomain(tmp_path, "main", {})
    selector = domain._scope_selector()
    path = tmp_path / ("critical-push.jsonl" if journal == "critical" else journal + ".jsonl")
    row = {"id": "review", "scopeKey": selector.scope_key, "aclBindings": selector.acl_bindings,
           "status": "pending_review"}
    record = json.dumps(row).encode()
    data = record + b"\r\n" + record + ending
    path.write_bytes(data)

    def read():
        if journal == "critical":
            return read_critical_journal(tmp_path, path)
        if journal == "dream":
            return read_records(domain, path, selector)
        return list(proposal_rows(path))

    if ending in (b"\n", b"\r\n"):
        assert read() == [row, row]
    else:
        with pytest.raises(ValueError, match="unfinished|invalid"):
            read()
    assert path.read_bytes() == data
