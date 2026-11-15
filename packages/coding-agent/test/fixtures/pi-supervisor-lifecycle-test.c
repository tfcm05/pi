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

int main(int argc, char **argv) {
	assert(argc == 2);
	alarm(15);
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
	puts("supervisor lifecycle and capacity checks passed");
	return 0;
}
