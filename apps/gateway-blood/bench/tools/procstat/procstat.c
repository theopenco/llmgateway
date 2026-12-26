// Prints CPU time and memory of one process as JSON lines, from proc_pid_rusage (macOS).
// Usage: procstat <pid> [interval-ms]. With an interval it samples until the process exits.
#include <libproc.h>
#include <mach/mach_time.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>

int main(int argc, char **argv) {
	if (argc < 2) {
		fprintf(stderr, "usage: procstat <pid> [interval-ms]\n");
		return 2;
	}
	pid_t pid = atoi(argv[1]);
	int interval = argc > 2 ? atoi(argv[2]) : 0;
	mach_timebase_info_data_t base;
	mach_timebase_info(&base);
	double to_us = (double)base.numer / base.denom / 1000.0;
	do {
		struct rusage_info_v6 info;
		if (proc_pid_rusage(pid, RUSAGE_INFO_V6, (rusage_info_t *)&info) != 0) {
			if (interval > 0) return 0;
			perror("proc_pid_rusage");
			return 1;
		}
		struct timespec now;
		clock_gettime(CLOCK_REALTIME, &now);
		printf("{\"t_ms\":%.3f,\"cpu_us\":%.0f,\"p_core_us\":%.0f,\"cycles\":%llu,\"instructions\":%llu,"
		       "\"rss_mb\":%.2f,\"footprint_mb\":%.2f,\"peak_footprint_mb\":%.2f}\n",
		       now.tv_sec * 1000.0 + now.tv_nsec / 1e6,
		       (info.ri_user_time + info.ri_system_time) * to_us,
		       (info.ri_user_ptime + info.ri_system_ptime) * to_us,
		       info.ri_cycles, info.ri_instructions,
		       info.ri_resident_size / 1048576.0, info.ri_phys_footprint / 1048576.0,
		       info.ri_lifetime_max_phys_footprint / 1048576.0);
		fflush(stdout);
		if (interval > 0) usleep(interval * 1000);
	} while (interval > 0);
	return 0;
}
