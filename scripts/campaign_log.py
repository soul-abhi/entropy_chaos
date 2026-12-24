"""Parser for the risk engine's one-line-per-cycle log output."""
import re

CYCLE_RE = re.compile(r"cycle state=(\w+) rrs=(\S+) decision=\S+ action=(\S+)")


def parse_engine_log(path):
    """Return the cycles recorded in one run's engine log."""
    cycles = []
    with open(path, errors="replace") as handle:
        for line in handle:
            if (match := CYCLE_RE.search(line)):
                state, rrs, action = match.groups()
                cycles.append({
                    "state": state,
                    "rrs": None if rrs == "-" else float(rrs),
                    # Drop pod names and reason lists so that actions can be counted.
                    "action": action.split(":")[0],
                })
    return cycles
