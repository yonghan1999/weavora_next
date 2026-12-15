"""Check complete benchmark CSV and summarize RSS and CPU. Python 3.8+."""
import csv
import os
from pathlib import Path
from statistics import median
import sys

# host / guest / completed exchanges
PHASES = {
    "idle": (0, 0, 0),
    "hosts": (128, 0, 0),
    "connected": (128, 384, 0),
    "exchanged": (128, 384, 384),
    "after_guests": (128, 0, 384),
    "disconnected": (0, 0, 384),
}
TICKS = int(os.getenv("CLK_TCK", os.sysconf("SC_CLK_TCK")))


def soak(rows):
    previous = -1
    for row in rows:
        rooms = int(row["rooms_total"])
        if (rooms <= previous or int(row["roundtrips_total"]) != rooms * 3
                or int(row["connections_total"]) != rooms * 4):
            raise ValueError("Invalid cumulative count")
        previous = rooms
    final = rows[-1]
    print(f'{final["elapsed_s"]} s, {previous} rooms, '
          f'{final["connections_total"]} connections, '
          f'{final["roundtrips_total"]} round trips, '
          f'{int(final["cpu_ticks"]) / TICKS:.2f} CPU s')
    rss = [int(r["rss_kib"]) / 1024 for r in rows]
    fds = [int(r["open_fds"]) for r in rows]
    print(f"RSS (MiB) initial {rss[0]:.2f}, max {max(rss):.2f}, final {rss[-1]:.2f}")
    print(f"FDs [{min(fds)}, {max(fds)}]")


def summary(rows):
    if not rows:
        raise ValueError("No data")
    if "rooms_total" in rows[0]:
        return soak(rows)
    tls = rows[0]["target"] == "rust_tls"
    targets = ("rust_tls", "caddy") if tls else ("go", "rust")
    rounds, incomplete = divmod(len(rows), len(PHASES) * len(targets))
    if incomplete or not rounds:
        raise ValueError("Incomplete CSV")
    for row in rows:
        hosts, guests, done = PHASES[row["phase"]]
        expected = (hosts, guests, hosts + guests, done, done * 2 * 6144)
        fields = ("rooms", "guests", "connections", "roundtrips", "signal_bytes")
        if tuple(int(row[k]) for k in fields) != expected:
            raise ValueError("Incorrect room, connection or payload counts")
    print(f"{rounds} rounds, median RSS in MiB, CPU s since launch, FDs")
    print(f"{'phase':14} {targets[0]:>17} {targets[1]:>19}")
    for phase in PHASES:
        rss = []
        print(f"{phase:14}", end="")
        for target in targets:
            cells = [r for r in rows if r["phase"] == phase and r["target"] == target]
            if sorted(int(r["round"]) for r in cells) != list(range(1, rounds + 1)):
                raise ValueError("Missing or duplicated trial")
            rss.append(median(int(r["rss_kib"]) for r in cells) / 1024)
            cpu = median(int(r["cpu_ticks"]) for r in cells) / TICKS
            fds = median(int(r["open_fds"]) for r in cells)
            print(f" {rss[-1]:6.2f} {cpu:6.3f} {fds:5g}", end="")
        if not tls:
            print(f"  RSS {100 * (rss[1] / rss[0] - 1):+.1f}%", end="")
        print()


if __name__ == "__main__":
    for source in sys.argv[1:] or [Path(__file__).with_name("results.csv")]:
        with open(source, newline="") as stream:
            summary(list(csv.DictReader(stream)))
