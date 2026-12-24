#!/usr/bin/env python3
"""Regenerate evaluation figures from a campaign run directory.

Produces:
  rrs-timeseries.png   RRS and the resulting chaos action per cycle, with every
                       repeat of each scenario drawn, plus the ungated arm's
                       trial-overlay view.
  arms-comparison.png  Client-visible outcome per arm: failure rate and the
                       extra failures that schedule-driven injection adds while
                       the system is already degraded.

Reads results/ written by scripts/run-campaign.sh; run scripts/analyze-campaign.py
first if you want the numeric summary.

Usage: python3 scripts/make-figures.py [results-dir]

Requires matplotlib.
"""
import json
import os
import sys

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from campaign_log import parse_engine_log  # noqa: E402

COLOURS = {
    "baseline": "#2e7d32",
    "degraded": "#e65100",
    "obs-loss": "#6a1b9a",
    "ungated": "#b71c1c",
}


def load_arm(results_dir, arm):
    runs = []
    run_number = 1
    while os.path.exists(os.path.join(results_dir, f"{arm}-run{run_number}-engine.log")):
        runs.append(parse_engine_log(
            os.path.join(results_dir, f"{arm}-run{run_number}-engine.log")))
        run_number += 1
    return runs


def load_client(results_dir, arm):
    clients = []
    run_number = 1
    while os.path.exists(os.path.join(results_dir, f"{arm}-run{run_number}-client.json")):
        with open(os.path.join(results_dir, f"{arm}-run{run_number}-client.json")) as handle:
            clients.append(json.load(handle))
        run_number += 1
    return clients


def action_marker_y(action):
    if action == "EVICTED_POD":
        return 1.0
    if action == "SKIPPED_COOLDOWN":
        return 0.5
    return 0.0


def figure_rrs(results_dir, arms, cycles_per_run=8):
    """RRS trace and per-cycle actions, repeats overlaid."""
    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(7, 5.2), sharex=True,
                                   gridspec_kw={"height_ratios": [2, 1]})

    span = cycles_per_run + 2
    separators = []

    for index, arm in enumerate(arms):
        runs = load_arm(results_dir, arm)
        if not runs:
            continue

        base = index * span
        if index:
            separators.append(base - 1)

        for run in runs:
            xs = [base + i + 1 for i in range(len(run))]
            rrs = [c["rrs"] for c in run]
            plotted = [(x, y) for x, y in zip(xs, rrs) if y is not None]

            if plotted:
                ax1.plot([p[0] for p in plotted], [p[1] for p in plotted],
                         "-o", color=COLOURS[arm], linewidth=1.0, markersize=3,
                         alpha=0.65)

            # Fail-closed cycles have no RRS but still get an action marker.
            for x, cycle in zip(xs, run):
                ax2.plot(x, action_marker_y(cycle["action"]), "o",
                         color=COLOURS[arm], markersize=3.5, alpha=0.65)

        ax1.plot([], [], "-o", color=COLOURS[arm], markersize=4,
                 label=f"{arm} ({len(runs)} runs x {cycles_per_run} cycles)")

    ax1.axhline(40, color="#b71c1c", linestyle="--", linewidth=0.9)
    ax1.axhline(70, color="#b71c1c", linestyle=":", linewidth=0.9)
    ax1.text(0.985, 0.53, "SAFE / MODERATE (40)", fontsize=6.5, color="#b71c1c",
             ha="right", transform=ax1.transAxes)
    ax1.text(0.985, 0.93, "MODERATE / CRITICAL (70)", fontsize=6.5, color="#b71c1c",
             ha="right", transform=ax1.transAxes)
    ax1.set_xlim(0, len(arms) * span - 1)
    ax1.set_ylabel("Resilience Risk Score")
    ax1.set_ylim(-4, 82)
    ax1.legend(handles=[
        Line2D([], [], color=COLOURS[a], marker="o", linestyle="-", markersize=4, alpha=0.65,
               label=f"{a} ({len(load_arm(results_dir, a))} runs)")
        for a in arms if load_arm(results_dir, a)
    ] + [
        Line2D([], [], color="#6a1b9a", marker="o", linestyle="none", markersize=4,
               markerfacecolor="white", markeredgewidth=1.2,
               label="obs-loss: no RRS (metrics unavailable)")
    ], fontsize=6.5, loc="upper left", framealpha=0.95)

    ax2.set_yticks([0, 0.5, 1])
    ax2.set_yticklabels(["blocked", "cooldown", "pod evicted"], fontsize=7.5)
    ax2.set_ylim(-0.35, 1.35)
    ax2.set_xlabel("Control cycle within each run (repeats overlaid)")

    for ax in (ax1, ax2):
        for separator in separators:
            ax.axvline(separator + 1, color="#b0b0b0", linewidth=0.7)
        ax.grid(alpha=0.3, linewidth=0.5)

    plt.tight_layout()
    plt.savefig("rrs-timeseries.png", dpi=300, facecolor="white")
    print("wrote rrs-timeseries.png")


def figure_arms(results_dir, arms):
    """Client-visible outcomes per arm, averaged over repeats."""
    labels, means, lows, highs, transport = [], [], [], [], []

    for arm in arms:
        clients = load_client(results_dir, arm)
        if not clients:
            continue

        rates = [c["failureRatePercent"] for c in clients]
        transport_errors = [c["transportErrors"] + c["timeouts"] for c in clients]

        labels.append(arm)
        means.append(sum(rates) / len(rates))
        lows.append(min(rates))
        highs.append(max(rates))
        transport.append(sum(transport_errors) / len(transport_errors))

    if not labels:
        return

    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(7, 3.0))

    positions = range(len(labels))
    errors = [[mean - low for mean, low in zip(means, lows)],
              [high - mean for mean, high in zip(means, highs)]]

    ax1.bar(positions, means, color=[COLOURS[a] for a in labels], width=0.6,
            yerr=errors, capsize=3, error_kw={"linewidth": 0.8})
    ax1.set_xticks(list(positions))
    ax1.set_xticklabels(labels, fontsize=8)
    ax1.set_ylabel("Client-visible\nfailure rate (%)", fontsize=8)
    ax1.set_ylim(0, max(highs) * 1.25)
    ax1.tick_params(axis="y", labelsize=7.5)
    ax1.grid(alpha=0.3, linewidth=0.5, axis="y")
    for position, mean in zip(positions, means):
        ax1.text(position, mean, f"{mean:.1f}", ha="center", va="bottom", fontsize=7)

    ax2.bar(positions, transport, color=[COLOURS[a] for a in labels], width=0.6)
    ax2.set_xticks(list(positions))
    ax2.set_xticklabels(labels, fontsize=8)
    ax2.set_ylabel("Client transport errors\n+ timeouts per run", fontsize=8)
    ax2.set_ylim(0, max(transport) * 1.3 if max(transport) > 0 else 1)
    ax2.tick_params(axis="y", labelsize=7.5)
    ax2.grid(alpha=0.3, linewidth=0.5, axis="y")
    for position, value in zip(positions, transport):
        ax2.text(position, value, f"{value:.1f}", ha="center", va="bottom", fontsize=7)

    plt.tight_layout()
    plt.savefig("arms-comparison.png", dpi=300, facecolor="white")
    print("wrote arms-comparison.png")


def main():
    results_dir = sys.argv[1] if len(sys.argv) > 1 else "results"
    figure_rrs(results_dir, ["baseline", "degraded", "obs-loss"])
    figure_arms(results_dir, ["baseline", "degraded", "ungated"])


if __name__ == "__main__":
    main()
