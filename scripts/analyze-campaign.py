#!/usr/bin/env python3
"""Summarise a campaign run directory produced by scripts/run-campaign.sh.

Reads each arm's engine logs and client stats from results/ and prints the
per-arm aggregates used in the evaluation results table, plus a machine-readable
summary at results/summary.json.

Usage: python3 scripts/analyze-campaign.py [results-dir]

Standard library only.
"""
import json
import os
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from campaign_log import parse_engine_log  # noqa: E402

ARMS = ["baseline", "degraded", "obs-loss", "ungated"]
BLOCKED_ACTIONS = ["SKIPPED", "BLOCKED_OBSERVABILITY_LOSS", "BLOCKED_SAFETY", "BLOCKED_PDB_LIMIT"]


def count_injections(path):
    """Pods deleted by the schedule-driven injector of the ungated arm."""
    if not os.path.exists(path):
        return 0
    with open(path, errors="replace") as handle:
        return sum("ungated injection: deleted" in line for line in handle)


def summarise_arm(results_dir, arm):
    """Collect every run of one arm.

    The ungated arm has no engine log (the risk engine is scaled to zero), so a
    run exists if either file is present.
    """
    runs = []
    run_number = 1

    while True:
        engine = os.path.join(results_dir, f"{arm}-run{run_number}-engine.log")
        client = os.path.join(results_dir, f"{arm}-run{run_number}-client.json")
        if not os.path.exists(engine) and not os.path.exists(client):
            break

        cycles = parse_engine_log(engine) if os.path.exists(engine) else []
        states = Counter(c["state"] for c in cycles)
        actions = Counter(c["action"] for c in cycles)
        rrs_values = [c["rrs"] for c in cycles if c["rrs"] is not None]

        entry = {
            "run": run_number,
            "cycles": len(cycles),
            "states": dict(states),
            "actions": dict(actions),
            "rrs_min": min(rrs_values) if rrs_values else None,
            "rrs_max": max(rrs_values) if rrs_values else None,
            "rrs_mean": (round(sum(rrs_values) / len(rrs_values), 2)
                         if rrs_values else None),
        }

        entry["injected"] = count_injections(
            os.path.join(results_dir, f"{arm}-run{run_number}-injections.log"))
        if actions.get("DRY_RUN_WOULD_EVICT"):
            print(f"warning: {arm} run{run_number} was recorded in dry-run mode", file=sys.stderr)

        if os.path.exists(client):
            with open(client) as handle:
                entry["client"] = json.load(handle)

        runs.append(entry)
        run_number += 1

    return runs


def mean(values):
    values = [v for v in values if v is not None]
    return round(sum(values) / len(values), 2) if values else None


def main():
    results_dir = sys.argv[1] if len(sys.argv) > 1 else "results"
    summary = {}

    for arm in ARMS:
        runs = summarise_arm(results_dir, arm)
        if not runs:
            continue

        deleted = [r["actions"].get("EVICTED_POD", 0) + r["injected"] for r in runs]
        blocked = [sum(r["actions"].get(a, 0) for a in BLOCKED_ACTIONS) for r in runs]
        cooldown = [r["actions"].get("SKIPPED_COOLDOWN", 0) for r in runs]

        state_keys = ["SAFE", "MODERATE", "CRITICAL", "UNKNOWN"]
        state_pct = {
            key: mean([
                (r["states"].get(key, 0) / r["cycles"] * 100) if r["cycles"] else None
                for r in runs
            ])
            for key in state_keys
        }

        client_runs = [r["client"] for r in runs if "client" in r]
        summary[arm] = {
            "runs": len(runs),
            "cycles_per_run": mean([r["cycles"] for r in runs]),
            "state_percent": state_pct,
            "rrs_min": min((r["rrs_min"] for r in runs if r["rrs_min"] is not None),
                           default=None),
            "rrs_max": max((r["rrs_max"] for r in runs if r["rrs_max"] is not None),
                           default=None),
            "rrs_mean": mean([r["rrs_mean"] for r in runs]),
            "pods_deleted_mean": mean(deleted),
            "pods_deleted_total": sum(deleted),
            "cooldown_skips_mean": mean(cooldown),
            "blocked_mean": mean(blocked),
            "client_failure_rate_mean": mean(
                [c.get("failureRatePercent") for c in client_runs]),
            "client_transport_errors_mean": mean(
                [c.get("transportErrors") for c in client_runs]),
            "client_timeouts_mean": mean([c.get("timeouts") for c in client_runs]),
            "client_requests_mean": mean([c.get("total") for c in client_runs]),
            "client_p95_ms_mean": mean([c.get("p95Ms") for c in client_runs]),
        }

        per_run = ", ".join(f"run{r['run']}:{r['cycles']}cyc" for r in runs)
        print(f"{arm:<10} {per_run}")

    out_path = os.path.join(results_dir, "summary.json")
    with open(out_path, "w") as handle:
        json.dump(summary, handle, indent=2)

    print(f"\nwrote {out_path}\n")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
