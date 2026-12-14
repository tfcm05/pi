#include "../../native/pi-supervisor.c"

#include <assert.h>
#include <sys/un.h>

static void send_byte(int fd) {
	assert(write(fd, "x", 1) == 1);
}

static void recv_byte(int fd) {
	char byte;
	assert(read(fd, &byte, 1) == 1);
}

static int bind_listener(const char *sock) {
	char err[256];
	int fd = pi_listen_unix(sock, err, sizeof(err));
	assert(fd >= 0);
	return fd;
}

static void assert_socket(const char *sock, const struct stat *expected) {
	struct stat current;
	assert(lstat(sock, &current) == 0);
	assert(current.st_dev == expected->st_dev && current.st_ino == expected->st_ino);
	int fd = socket(AF_UNIX, SOCK_STREAM, 0);
	assert(fd >= 0);
	struct sockaddr_un addr;
	memset(&addr, 0, sizeof(addr));
	addr.sun_family = AF_UNIX;
	assert(strlen(sock) < sizeof(addr.sun_path));
	strcpy(addr.sun_path, sock);
	assert(connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0);
	close(fd);
}

/* Pipes hold the retiring process between stop and final worker cleanup. */
static void handoff(const char *dir, int displaced, int direct_cleanup) {
	char sock[PI_PATH_MAX];
	assert(snprintf(sock, sizeof(sock), "%s/daemon.sock", dir) > 0);
	assert(setenv("PI_DAEMON_SOCK", sock, 1) == 0);
	int ready[2], gate[2];
	assert(pipe(ready) == 0 && pipe(gate) == 0);
	pid_t old = fork();
	assert(old >= 0);
	if (old == 0) {
		close(ready[0]);
		close(gate[1]);
		listen_fd = bind_listener(sock);
		struct stat st;
		assert(lstat(sock, &st) == 0);
		socket_dev = st.st_dev;
		socket_ino = st.st_ino;
		socket_owned = 1;
		if (direct_cleanup) {
			sigset_t set, previous;
			sigemptyset(&set);
			sigaddset(&set, SIGTERM);
			assert(sigprocmask(SIG_BLOCK, &set, &previous) == 0);
			pid_t supervisor = getpid();
			pid_t worker = fork();
			assert(worker >= 0);
			if (worker == 0) {
				close(listen_fd);
				int sig;
				assert(sigwait(&set, &sig) == 0 && sig == SIGTERM);
				/* Freeze final cleanup while the successor binds. */
				assert(kill(supervisor, SIGSTOP) == 0);
				send_byte(ready[1]);
				recv_byte(gate[0]);
				_exit(0);
			}
			assert(sigprocmask(SIG_SETMASK, &previous, NULL) == 0);
			workers[0].alive = 1;
			workers[0].pid = worker;
			workers[0].fd = -1;
			send_byte(ready[1]);
			recv_byte(gate[0]);
			cleanup_and_exit(0);
		}
		send_byte(ready[1]);
		recv_byte(gate[0]);
		request_stop();
		assert(listen_fd == -1 && !socket_owned);
		if (!displaced) {
			assert(access(sock, F_OK) != 0 && errno == ENOENT);
		}
		request_stop();
		send_byte(ready[1]);
		recv_byte(gate[0]);
		/* Repeated retirement must not inspect a successor's pathnames. */
		request_stop();
		retire_listener();
		cleanup_and_exit(0);
	}
	close(ready[1]);
	close(gate[0]);
	recv_byte(ready[0]);
	int successor = -1;
	struct stat replacement;
	if (displaced) {
		/* A still-live orphan retains its fd after the pathname is replaced. */
		assert(unlink(sock) == 0);
		successor = bind_listener(sock);
		assert(lstat(sock, &replacement) == 0);
	}
	send_byte(gate[1]);
	recv_byte(ready[0]);
	if (direct_cleanup) {
		int status;
		assert(waitpid(old, &status, WUNTRACED) == old && WIFSTOPPED(status));
		assert(access(sock, F_OK) != 0 && errno == ENOENT);
	}
	if (!displaced) {
		successor = bind_listener(sock);
		assert(lstat(sock, &replacement) == 0);
	}
	assert_socket(sock, &replacement);
	send_byte(gate[1]);
	if (direct_cleanup) assert(kill(old, SIGCONT) == 0);
	int status;
	assert(waitpid(old, &status, 0) == old);
	assert(WIFEXITED(status) && WEXITSTATUS(status) == 0);
	assert_socket(sock, &replacement);
	close(successor);
	close(ready[0]);
	close(gate[1]);
	assert(unlink(sock) == 0);
}

static int cap(const char *raw) {
	return pi_parse_int(raw, PI_WORKER_CAP_DEFAULT, 1, PI_WORKER_CAP_MAX);
}

/* A missing worker_addon that sorts after an existing worker_bin is hashed, not
 * skipped, and frees each path once: its absence and its return both change the hash. */
static void assert_build_hash_missing_later_file(const char *root) {
	char dir_template[PI_PATH_MAX];
	int written = snprintf(dir_template, sizeof(dir_template), "%s/pi-build-hash-XXXXXX", root);
	assert(written > 0 && (size_t)written < sizeof(dir_template));
	char *dir = mkdtemp(dir_template);
	assert(dir != NULL);
	char bin[PI_PATH_MAX];
	assert(snprintf(bin, sizeof(bin), "%s/aa-worker", dir) > 0);
	int fd = open(bin, O_WRONLY | O_CREAT | O_EXCL, 0600);
	assert(fd >= 0);
	assert(close(fd) == 0);
	assert(snprintf(worker_bin, sizeof(worker_bin), "%s", bin) > 0);
	assert(snprintf(worker_addon, sizeof(worker_addon), "%s/zzz-missing", dir) > 0);
	uint64_t missing = 0;
	assert(compute_build_hash(&missing) == 0);
	fd = open(worker_addon, O_WRONLY | O_CREAT | O_EXCL, 0600);
	assert(fd >= 0);
	assert(close(fd) == 0);
	uint64_t present = 0;
	assert(compute_build_hash(&present) == 0);
	assert(present != missing);
	assert(unlink(worker_addon) == 0);
	uint64_t removed = 0;
	assert(compute_build_hash(&removed) == 0);
	assert(removed == missing);
	worker_bin[0] = '\0';
	worker_addon[0] = '\0';
	assert(unlink(bin) == 0);
	assert(rmdir(dir) == 0);
}

int main(int argc, char **argv) {
	assert(argc == 2);
	alarm(15);
	assert_build_hash_missing_later_file(argv[1]);
	assert(cap(NULL) == 4);
	assert(cap("") == 4);
	assert(cap("1") == 1);
	assert(cap("8") == 8);
	const char *invalid[] = {"0", "-1", "9", "999999999999999999999999999", "no", "2x", "4.5"};
	for (size_t i = 0; i < sizeof(invalid) / sizeof(invalid[0]); i++) {
		assert(cap(invalid[i]) == 4);
	}
	handoff(argv[1], 0, 0);
	handoff(argv[1], 1, 0);
	handoff(argv[1], 0, 1);

	/* A deferred stop suppresses shrinking. An expired shrink deadline must
	 * not force poll() to spin while the last client is still running. */
	workers[0] = (pool_worker){ .alive = 1, .ready = 1, .busy = 1 };
	workers[1] = workers[2] = (pool_worker){ .fd = -1, .alive = 1, .ready = 1, .idle_since_ms = 1 };
	assert(shrink_workers(1) == 1 + surplus_grace_ms);
	request_stop();
	assert(pending_stop && !stopping);
	assert(shrink_workers(1 + surplus_grace_ms) == 0);
	assert(workers[1].alive && workers[2].alive);
	puts("supervisor lifecycle and capacity checks passed");
	return 0;
}
