package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

func cpuTicks(pid int) (int64, error) {
	stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0, err
	}
	// Process names can contain spaces. The first remaining field is #3.
	line := string(stat)
	fields := strings.Fields(line[strings.LastIndexByte(line, ')')+1:])
	if len(fields) < 13 {
		return 0, fmt.Errorf("incomplete /proc/%d/stat", pid)
	}
	var ticks int64
	for _, field := range fields[11:13] {
		value, err := strconv.ParseInt(field, 10, 64)
		if err != nil {
			return 0, err
		}
		ticks += value
	}
	return ticks, nil
}

type metrics struct {
	rss, pss, private, peak, cpu int64
	fds                          int
}

func measure(pid int) (metrics, error) {
	cpu, err := cpuTicks(pid)
	if err != nil {
		return metrics{}, err
	}
	fds, err := os.ReadDir(fmt.Sprintf("/proc/%d/fd", pid))
	if err != nil {
		return metrics{}, err
	}
	// Linux reports these fields in KiB. VmHWM is approximate and
	// cumulative, distinct from a stage's smaps_rollup snapshot.
	kib := make(map[string]int64)
	for _, file := range []string{"smaps_rollup", "status"} {
		b, err := os.ReadFile(fmt.Sprintf("/proc/%d/%s", pid, file))
		if err != nil {
			return metrics{}, err
		}
		for _, line := range strings.Split(string(b), "\n") {
			parts := strings.Fields(line)
			if len(parts) != 3 || parts[2] != "kB" {
				continue
			}
			n, err := strconv.ParseInt(parts[1], 10, 64)
			if err != nil {
				return metrics{}, err
			}
			kib[strings.TrimSuffix(parts[0], ":")] = n
		}
	}
	for _, field := range []string{"Rss", "Pss", "Private_Clean", "Private_Dirty", "VmHWM"} {
		if _, ok := kib[field]; !ok {
			return metrics{}, fmt.Errorf("missing /proc metric %s", field)
		}
	}
	return metrics{
		rss: kib["Rss"], pss: kib["Pss"], peak: kib["VmHWM"],
		private: kib["Private_Clean"] + kib["Private_Dirty"] + kib["Private_Hugetlb"],
		fds:     len(fds), cpu: cpu,
	}, nil
}
