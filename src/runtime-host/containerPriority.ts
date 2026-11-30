// The Docker engine translates shares and block I/O weight into its cgroup
// driver's units. These apply to a whole serving container.
export const SERVING_CONTAINER_PRIORITY = ["--cpu-shares", "51200", "--blkio-weight", "1000"];
