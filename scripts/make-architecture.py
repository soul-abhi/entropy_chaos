#!/usr/bin/env python3
"""Render architecture.png for documentation and presentation.

Draws the current control loop: the load generator drives Service A through the
Service DNS name; every pod of both services is scraped individually through a
headless Service; the risk engine queries Prometheus, publishes its own verdicts
back as metrics, and on an ALLOW decision evicts a pod through the Kubernetes
API, which the Deployment controller then replaces. Grafana reads Prometheus.

Layout is a ring: the intervention path runs clockwise and the recovery path
returns along the bottom channel, so no arrow crosses a box.

Usage: python3 scripts/make-architecture.py   (writes architecture.png)
"""
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyArrowPatch, FancyBboxPatch, Rectangle

plt.rcParams["font.family"] = "DejaVu Sans"

C_APP, C_APP_E = "#e8f1fb", "#2f6fb0"
C_METRICS, C_METRICS_E = "#fdece7", "#c4472a"
C_CTRL, C_CTRL_E = "#e9f5ec", "#2e7d32"
C_K8S, C_K8S_E = "#f2eef8", "#5b3f96"
C_OBS, C_OBS_E = "#fdf3e7", "#b8860b"
C_CLIENT, C_CLIENT_E = "#eef7ee", "#4a7c59"

fig, ax = plt.subplots(figsize=(7.0, 4.6))
ax.set_xlim(0, 100)
ax.set_ylim(0, 74)
ax.axis("off")


def box(x, y, w, h, title, subtitle="", face="white", edge="black",
        title_size=8.5, sub_size=6.4):
    ax.add_patch(FancyBboxPatch((x, y), w, h, boxstyle="round,pad=0.5,rounding_size=1.4",
                                linewidth=1.2, facecolor=face, edgecolor=edge))
    if subtitle:
        ax.text(x + w / 2, y + h * 0.70, title, ha="center", va="center",
                fontsize=title_size, fontweight="bold", color="#111")
        ax.text(x + w / 2, y + h * 0.30, subtitle, ha="center", va="center",
                fontsize=sub_size, color="#333", linespacing=1.5)
    else:
        ax.text(x + w / 2, y + h / 2, title, ha="center", va="center",
                fontsize=title_size, fontweight="bold", color="#111")


def arrow(p1, p2, colour="#333", style="-|>", lw=1.1):
    ax.add_patch(FancyArrowPatch(p1, p2, arrowstyle=style, mutation_scale=10,
                                 linewidth=lw, color=colour, shrinkA=0, shrinkB=0))


def label(x, y, text, colour="#333", size=6.2, ha="center", va="center"):
    ax.text(x, y, text, ha=ha, va=va, fontsize=size, color=colour, linespacing=1.3,
            bbox=dict(boxstyle="round,pad=0.2", facecolor="white",
                      edgecolor="none", alpha=0.92))


ax.add_patch(Rectangle((2, 38), 24, 30, linewidth=1.0, edgecolor="#9bb8d3",
                       facecolor="#f7fbff", linestyle="--", zorder=0))
ax.text(14, 65.4, "Instrumented microservices (Kubernetes Deployment)",
        ha="center", va="center", fontsize=6.0, color="#4a6d92",
        bbox=dict(boxstyle="round,pad=0.25", facecolor="#f7fbff", edgecolor="none"))
box(4, 52, 20, 12, "Service A  (2 replicas)",
    "Node.js API :3000\n/api, /health, /metrics", C_APP, C_APP_E, title_size=7.4, sub_size=6.0)
box(4, 40, 20, 10, "Service B",
    "worker simulation :3001", C_APP, C_APP_E, title_size=7.6, sub_size=6.0)

box(2, 8, 24, 20, "Load generator", "4 workers, ~5.6 req/s\nagainst the Service DNS name\n"
    "records status + duration\nof every request", C_CLIENT, C_CLIENT_E,
    title_size=8, sub_size=6.0)

box(34, 44, 24, 20, "Prometheus", ":9090\nscrapes every pod\nevery 5 s", C_METRICS, C_METRICS_E)
box(34, 8, 24, 20, "Grafana", ":3003\nprovisioned dashboard", C_OBS, C_OBS_E)

box(68, 40, 30, 24, "Risk Engine", ":3002   evaluate--act loop every 30 s\n\n"
    "RRS = weighted sum of latency, error,\nCPU and memory\n"
    "state: SAFE / MODERATE / CRITICAL\n"
    "/decision (JSON)   /metrics (Prometheus)", C_CTRL, C_CTRL_E,
    title_size=8, sub_size=6.0)

box(68, 8, 30, 18, "Kubernetes API", "evict one Service A pod\n"
    "(SAFE state + cooldown only)\nDeployment controller self-heals",
    C_K8S, C_K8S_E, title_size=8, sub_size=6.0)

arrow((14, 28), (14, 38), C_CLIENT_E)
label(19.5, 33, "5.6 req/s", C_CLIENT_E)
arrow((26, 56), (34, 58), C_APP_E)
label(30, 60.2, "scrape\n/metrics", C_APP_E)
arrow((26, 44), (34, 50), C_APP_E)

arrow((58, 58), (68, 57), C_METRICS_E)
label(63, 60.6, "PromQL\nquery", C_METRICS_E)

arrow((68, 46), (58, 47), C_CTRL_E)
label(63, 51.5, "/metrics", C_CTRL_E)

arrow((83, 40), (83, 26), C_CTRL_E)
label(83, 33, "ALLOW_CHAOS", C_CTRL_E)

# The return path is routed round the margins so it crosses no box.
arrow((68, 14), (60, 14), C_K8S_E, style="-")
arrow((60, 14), (60, 3), C_K8S_E, style="-")
arrow((60, 3), (0.6, 3), C_K8S_E)
label(34, 0.6, "pod evicted  ->  Kubernetes recreates it (~1-2 s)", C_K8S_E, size=6.2)
arrow((0.6, 3), (0.6, 57), C_K8S_E, style="-")
arrow((0.6, 57), (4, 57), C_K8S_E)

arrow((46, 28), (46, 44), C_OBS_E)
label(46, 36, "dashboard\nqueries", C_OBS_E)

ax.text(50, 71.5, "fail closed: if any metric is unavailable, state UNKNOWN and chaos is BLOCKED",
        ha="center", va="center", fontsize=6.2, color="#b71c1c",
        bbox=dict(boxstyle="round,pad=0.35", facecolor="#fdf3f3",
                  edgecolor="#b71c1c", linewidth=0.7))

plt.tight_layout(pad=0.2)
plt.savefig("architecture.png", dpi=300, facecolor="white")
print("wrote architecture.png")
