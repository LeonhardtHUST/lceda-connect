"""Count synthetic SDK reference tokens from the A27_REFERENCE_V1 test frames.

Requires an already-installed tiktoken and the matching, trusted local o200k_base
vocabulary file. No implicit download or cache lookup is permitted.
"""

import argparse
from base64 import b64decode
from collections import defaultdict
from hashlib import sha256
from importlib.metadata import version
import json
from pathlib import Path
import sys
from unittest.mock import patch

PREFIX = "A27_REFERENCE_V1 "


def read_frames(lines):
    frames = [json.loads(line[len(PREFIX):]) for raw in lines if (line := raw.strip()).startswith(PREFIX)]
    if not all(isinstance(frame, dict) for frame in frames):
        raise ValueError("expected object reference frames")
    if len(frames) < 3 or frames[0].get("kind") != "entry" or frames[-1] != {"kind": "end"}:
        raise ValueError("expected exactly one complete synthetic reference run")
    entry, attempts = frames[0], frames[1:-1]
    if len(attempts) != entry["attempts"]:
        raise ValueError("incomplete attempt count")
    for index, attempt in enumerate(attempts):
        if (attempt.get("kind") != "attempt" or attempt.get("index") != index or
                attempt.get("category") not in {"covered", "disabled", "miss"}):
            raise ValueError("invalid attempt sequence or category")
    if sum(a["category"] == "covered" for a in attempts) != entry["coveredQueries"]:
        raise ValueError("wrong covered-query count")
    def payload(value):
        if not isinstance(value, str) or not isinstance(parsed := json.loads(value), dict):
            raise ValueError("only literal SDK JSON object payloads can be measured")
        return parsed

    lists = {key: payload(entry[key]) for key in ("entry", "full", "core")}
    catalog = {tool["name"]: tool for tool in lists["full"]["tools"]}
    discover = catalog["lceda_discover"]
    if (lists["entry"]["tools"] != [discover] or discover not in lists["core"]["tools"] or
            any(not isinstance(row.get("instructions"), str) for row in lists.values()) or
            any(tool.get("inputSchema", {}).get("type") != "object" for tool in catalog.values())):
        raise ValueError("unexpected reference list or discovery schema")
    for attempt in attempts:
        call, result = (payload(attempt[key]) for key in ("request", "result"))
        if call["name"] != "lceda_discover" or not isinstance(call["arguments"]["query"], str):
            raise ValueError("expected a synthetic discovery call")
        if result.get("isError") or not isinstance(result.get("content"), list):
            raise ValueError("reference batch must complete without RPC or tool errors")
        discovery = result["structuredContent"]
        hits = discovery["hits"]
        match = discovery["matchedBy"]
        category = attempt["category"]
        if category == "miss" and (hits or match != "none"):
            raise ValueError("a miss contains matches")
        if category != "miss" and (not hits or match != "intent_alias"):
            raise ValueError("expected nonempty intent results")
        for hit in hits:
            if category == "covered" and (
                hit["toolName"] not in catalog or hit["availability"] != "available" or
                hit["registered"] is not True or
                hit["inputSchemaRef"] != {"method": "tools/list", "toolName": hit["toolName"]}
            ):
                raise ValueError("covered hit lacks its registered schema reference")
            if category == "disabled" and (
                hit["registered"] is not False or hit["availability"] != "disabled_by_toolset" or
                hit["inputSchemaRef"] is not None
            ):
                raise ValueError("disabled hit contains a registration or schema reference")
    return entry, attempts


def local_encoding(vocabulary):
    import tiktoken
    from tiktoken_ext import openai_public

    data = vocabulary.read_bytes()
    digest = sha256(data).hexdigest()

    def checked_merges(_remote, expected_hash=None):
        if expected_hash != digest:
            raise ValueError("local vocabulary does not match installed o200k_base metadata")
        # Parse the same verified bytes, never a URL or cache location.
        merges = {}
        for line in data.splitlines():
            if line:
                token, rank = line.split()
                merges[b64decode(token, validate=True)] = int(rank)
        return merges

    with patch.object(openai_public, "load_tiktoken_bpe", checked_merges):
        parameters = openai_public.o200k_base()
    if parameters["name"] != "o200k_base":
        raise ValueError("unexpected encoding metadata")
    return tiktoken.Encoding(**parameters), digest


def summarize(entry, attempts, count):
    lists = {name: count(entry[name]) for name in ("entry", "full", "core")}
    by_category = defaultdict(list)
    all_costs = []
    for row in attempts:
        cost = count(row["request"]) + count(row["result"])
        all_costs.append(cost)
        by_category[row["category"]].append(cost)
    covered = by_category["covered"]
    return {
        "measurement": "synthetic SDK JSON reference, not Host prompt cost",
        "hostExposureVerified": False,
        "lists": lists,
        "entryBudgetTokens": 1500,
        "entryWithinBudget": lists["entry"] <= 1500,
        "attempts": len(all_costs),
        "totalAttemptTokens": sum(all_costs),
        "categories": {
            name: {"count": len(costs), "tokenCounts": costs, "totalTokens": sum(costs)}
            for name, costs in sorted(by_category.items())
        },
        "allAttemptTokensPerCoveredQuery": sum(all_costs) / len(covered) if covered else None,
        "coveredQueryOnlyTokens": covered,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vocabulary", type=Path, required=True, help="verified local o200k_base.tiktoken file")
    args = parser.parse_args()
    try:
        entry, attempts = read_frames(sys.stdin)
        encoding, digest = local_encoding(args.vocabulary)
        evidence = summarize(entry, attempts, lambda text: len(encoding.encode_ordinary(text)))
        evidence.update(tokenizer="o200k_base", tiktokenVersion=version("tiktoken"), vocabularySha256=digest)
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 0 if evidence["entryWithinBudget"] else 1
    except (AttributeError, ImportError, KeyError, OSError, TypeError, ValueError) as error:
        parser.exit(2, f"Reference token measurement unavailable: {error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
