"""Do two organizations hold the same CRM credentials? Answers match / no-match.

Phase 7.9.3. For the source record ids that two organizations both hold (see
docs/dynamic-agents-phase-7.8.md section 3.2), this checks whether the two
connections are the same CRM account.

Safety rules, all enforced in code:

* It does nothing without --approved-in-memory-comparison. Run it only after the
  person responsible for the data has approved the comparison.
* Credentials are read and decrypted by the application's own lookup, compared
  in memory with a constant-time comparison and dropped. They are never
  printed, logged, written to a file or returned.
* The output is one of: "match", "no-match", "unavailable". Nothing else about
  either connection is shown, not even its address.
* It only reads. It never changes a credential, a connection, a record, or
  merges anything.

Run from python-agent/:

    python -m scripts.crm_credential_compare --org-a <id> --org-b <id> --approved-in-memory-comparison
"""

import argparse
import hmac
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

MATCH, NO_MATCH, UNAVAILABLE = "match", "no-match", "unavailable"


def compare(organization_a: str, organization_b: str, lookup=None) -> str:
    """"match" only when both organizations have a connection and its address
    and key are identical. "unavailable" when either can't be read or the two
    ids are the same or empty. The credentials never leave this function."""
    if not organization_a or not organization_b or organization_a == organization_b:
        return UNAVAILABLE
    if lookup is None:
        from app.integrations.prospectconnect import resolve_external_credentials as lookup

    try:
        first, second = lookup(organization_a), lookup(organization_b)
    except Exception:  # the class and message could carry a key or address
        return UNAVAILABLE
    if not first or not second:
        return UNAVAILABLE

    same_host = hmac.compare_digest(first[0].encode(), second[0].encode())
    same_key = hmac.compare_digest(first[1].encode(), second[1].encode())
    return MATCH if same_host and same_key else NO_MATCH


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compare two organizations' CRM credentials in memory (match / no-match only).")
    parser.add_argument("--org-a", required=True)
    parser.add_argument("--org-b", required=True)
    parser.add_argument(
        "--approved-in-memory-comparison",
        action="store_true",
        help="required: confirms the data owner approved decrypting both credentials in memory",
    )
    args = parser.parse_args(argv)

    if not args.approved_in_memory_comparison:
        print("Refused: this decrypts two credentials in memory. Get approval, then pass --approved-in-memory-comparison.", file=sys.stderr)
        return 3

    from dotenv import load_dotenv

    load_dotenv()
    print(compare(args.org_a, args.org_b))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
