package main

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Metrics is a point-in-time VPS snapshot (vps.metrics, SILENT).
type Metrics struct {
	CPUPercent  float64 `json:"cpu_percent"`
	RAMPercent  float64 `json:"ram_percent"`
	RAMTotalMB  uint64  `json:"ram_total_mb"`
	RAMUsedMB   uint64  `json:"ram_used_mb"`
	DiskPercent float64 `json:"disk_percent"`
	DiskTotalGB float64 `json:"disk_total_gb"`
	DiskUsedGB  float64 `json:"disk_used_gb"`
	Load1       float64 `json:"load1"`
	Load5       float64 `json:"load5"`
	Load15      float64 `json:"load15"`
	UptimeSec   float64 `json:"uptime_seconds"`
}

// MetricsCollector reads /proc (injectable root for tests) and statfs.
type MetricsCollector struct {
	ProcRoot    string
	DiskPath    string
	SampleDelay time.Duration // between the two CPU samples
	Sleep       func(time.Duration)
	Statfs      func(path string) (total, available uint64, err error)
}

func (c MetricsCollector) procRoot() string {
	if c.ProcRoot != "" {
		return c.ProcRoot
	}
	return "/proc"
}

func (c MetricsCollector) Collect() (Metrics, error) {
	var m Metrics
	first, err := c.readCPU()
	if err != nil {
		return m, err
	}
	delay := c.SampleDelay
	if delay == 0 {
		delay = 200 * time.Millisecond
	}
	if c.Sleep != nil {
		c.Sleep(delay)
	} else if delay > 0 {
		time.Sleep(delay)
	}
	second, err := c.readCPU()
	if err != nil {
		return m, err
	}
	m.CPUPercent = cpuPercent(first, second)

	totalKB, availKB, err := c.readMeminfo()
	if err != nil {
		return m, err
	}
	m.RAMTotalMB = totalKB / 1024
	m.RAMUsedMB = (totalKB - availKB) / 1024
	if totalKB > 0 {
		m.RAMPercent = clampPercent(float64(totalKB-availKB) / float64(totalKB) * 100)
	}

	diskPath := c.DiskPath
	if diskPath == "" {
		diskPath = "/"
	}
	statfs := c.Statfs
	if statfs == nil {
		statfs = defaultStatfs
	}
	diskTotal, diskAvail, err := statfs(diskPath)
	if err != nil {
		return m, fmt.Errorf("statfs %s: %w", diskPath, err)
	}
	if diskAvail > diskTotal {
		return m, fmt.Errorf("statfs %s: available %d exceeds total %d", diskPath, diskAvail, diskTotal)
	}
	const gib = 1 << 30
	m.DiskTotalGB = float64(diskTotal) / gib
	m.DiskUsedGB = float64(diskTotal-diskAvail) / gib
	if diskTotal > 0 {
		m.DiskPercent = clampPercent(float64(diskTotal-diskAvail) / float64(diskTotal) * 100)
	}

	if raw, err := os.ReadFile(filepath.Join(c.procRoot(), "loadavg")); err == nil {
		m.Load1, m.Load5, m.Load15 = parseLoadavg(string(raw))
	}
	if raw, err := os.ReadFile(filepath.Join(c.procRoot(), "uptime")); err == nil {
		fields := strings.Fields(string(raw))
		if len(fields) > 0 {
			if v, err := strconv.ParseFloat(fields[0], 64); err == nil && isFiniteNonNegative(v) {
				m.UptimeSec = v
			}
		}
	}
	return m, nil
}

func defaultStatfs(path string) (total, available uint64, err error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0, err
	}
	return st.Blocks * uint64(st.Bsize), st.Bavail * uint64(st.Bsize), nil
}

type cpuSample struct{ total, idle uint64 }

func (c MetricsCollector) readCPU() (cpuSample, error) {
	raw, err := os.ReadFile(filepath.Join(c.procRoot(), "stat"))
	if err != nil {
		return cpuSample{}, fmt.Errorf("read proc stat: %w", err)
	}
	return parseCPUStat(string(raw))
}

// parseCPUStat parses the aggregate "cpu" line of /proc/stat.
func parseCPUStat(content string) (cpuSample, error) {
	for _, line := range strings.Split(content, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 || fields[0] != "cpu" {
			continue
		}
		var s cpuSample
		for i, f := range fields[1:] {
			v, err := strconv.ParseUint(f, 10, 64)
			if err != nil {
				return s, fmt.Errorf("parse cpu field %q: %w", f, err)
			}
			s.total += v
			if i == 3 || i == 4 { // idle + iowait
				s.idle += v
			}
		}
		return s, nil
	}
	return cpuSample{}, fmt.Errorf("no cpu line in proc stat")
}

func cpuPercent(first, second cpuSample) float64 {
	// Counter reset/wrap or inconsistent samples: report 0 rather
	// than an underflowed nonsense percent.
	if second.total <= first.total || second.idle < first.idle {
		return 0
	}
	totalDelta := second.total - first.total
	idleDelta := second.idle - first.idle
	if idleDelta > totalDelta {
		return 0
	}
	return clampPercent(float64(totalDelta-idleDelta) / float64(totalDelta) * 100)
}

func clampPercent(f float64) float64 {
	if math.IsNaN(f) || f < 0 {
		return 0
	}
	if f > 100 {
		return 100
	}
	return f
}

func isFiniteNonNegative(f float64) bool {
	return !math.IsNaN(f) && !math.IsInf(f, 0) && f >= 0
}

func (c MetricsCollector) readMeminfo() (totalKB, availKB uint64, err error) {
	raw, err := os.ReadFile(filepath.Join(c.procRoot(), "meminfo"))
	if err != nil {
		return 0, 0, fmt.Errorf("read meminfo: %w", err)
	}
	return parseMeminfo(string(raw))
}

func parseMeminfo(content string) (totalKB, availKB uint64, err error) {
	var haveTotal, haveAvail bool
	for _, line := range strings.Split(content, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		switch fields[0] {
		case "MemTotal:":
			totalKB, err = strconv.ParseUint(fields[1], 10, 64)
			haveTotal = err == nil
		case "MemAvailable:":
			availKB, err = strconv.ParseUint(fields[1], 10, 64)
			haveAvail = err == nil
		}
		if err != nil {
			return 0, 0, fmt.Errorf("parse meminfo %s: %w", fields[0], err)
		}
	}
	if !haveTotal || !haveAvail || totalKB == 0 || availKB > totalKB {
		return 0, 0, fmt.Errorf("meminfo missing valid MemTotal/MemAvailable")
	}
	return totalKB, availKB, nil
}

func parseLoadavg(content string) (l1, l5, l15 float64) {
	fields := strings.Fields(content)
	if len(fields) >= 3 {
		parse := func(s string) float64 {
			v, err := strconv.ParseFloat(s, 64)
			if err != nil || !isFiniteNonNegative(v) {
				return 0
			}
			return v
		}
		l1, l5, l15 = parse(fields[0]), parse(fields[1]), parse(fields[2])
	}
	return l1, l5, l15
}
