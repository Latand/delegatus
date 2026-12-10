// The Docker engine translates shares and block I/O weight into its cgroup
// driver's units. These apply to a whole serving container.
export const SERVING_CPU_SHARES = 51200;
export const SERVING_BLKIO_WEIGHT = 1000;
export const SERVING_CONTAINER_PRIORITY = ["--cgroup-parent", "user.slice", "--cgroupns", "private", "--cpu-shares", String(SERVING_CPU_SHARES), "--blkio-weight", String(SERVING_BLKIO_WEIGHT)];
