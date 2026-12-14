#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "pi-supervisor.h"
#include "pi-protocol.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define PI_WORKER_CAP_DEFAULT 4
#define PI_WORKER_CAP_MAX 8
#define PI_IDLE_EXIT_MS_DEFAULT (10 * 60 * 1000)
#define PI_WORKER_CONTROL_FD 3
#define PI_SHUTDOWN_WAIT_MS 2000
#define PI_BUILD_CHECK_INTERVAL_MS 500
#define PI_ACCEPT_POLL_MS 1000
#define PI_SURPLUS_GRACE_MS_DEFAULT 30000
#define PI_SURPLUS_GRACE_MS_MAX 3600000
#define PI_FP_MAX_FILES 256
#define PI_PENDING_CLIENT_CAP 16

typedef struct {
	int fd;
	int64_t deadline_ms;
	pi_frame_reader reader;
} pending_client;

typedef struct {
	pid_t pid;
	int fd;
	int alive;
	int ready;
	int busy;
	int has_pending;
	int64_t ready_deadline_ms;
	int64_t idle_since_ms;
	uint64_t last_request;
	pi_frame pending;
} pool_worker;

static volatile sig_atomic_t stop_requested = 0;
static volatile sig_atomic_t child_exited = 0;

static int listen_fd = -1;
static dev_t socket_dev;
static ino_t socket_ino;
static int socket_owned = 0;
static int stopping = 0;
static int pending_stop = 0;
static int worker_cap = PI_WORKER_CAP_DEFAULT;
static int idle_exit_ms = PI_IDLE_EXIT_MS_DEFAULT;
static int spawn_timeout_ms = PI_SPAWN_TIMEOUT_MS_DEFAULT;
static int surplus_grace_ms = PI_SURPLUS_GRACE_MS_DEFAULT;
static int64_t idle_deadline_ms = 0;
static pool_worker workers[PI_WORKER_CAP_MAX];
static char worker_node[PI_PATH_MAX];
static char worker_bin[PI_PATH_MAX];
static char worker_addon[PI_PATH_MAX];
static char supervisor_exe[PI_PATH_MAX];
static uint64_t build_hash = 0;
static int build_hash_ok = 0;
static int64_t last_build_check_ms = 0;

static void on_stop_signal(int sig) {
	(void)sig;
	stop_requested = 1;
}

static void on_child_signal(int sig) {
	(void)sig;
	child_exited = 1;
}

static void daemon_log(const char *fmt, ...) {
	va_list ap;
	fputs("pi-daemon: ", stderr);
	va_start(ap, fmt);
	vfprintf(stderr, fmt, ap);
	va_end(ap);
	fputc('\n', stderr);
	fflush(stderr);
}

static void close_frame_stdio(pi_frame *frame) {
	if (!frame) return;
	pi_close_fd(&frame->stdin_fd);
	pi_close_fd(&frame->stdout_fd);
	pi_close_fd(&frame->stderr_fd);
}

static void reply_and_close(int *client_fd, int32_t code) {
	if (!client_fd || *client_fd < 0) return;
	char err[256];
	(void)pi_send_reply(*client_fd, code, err, sizeof(err));
	pi_close_fd(client_fd);
}

static int in_flight(void) {
	int n = 0;
	for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
		if (workers[i].alive && (workers[i].busy || workers[i].has_pending)) n++;
	}
	return n;
}

static int alive_count(void) {
	int n = 0;
	for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
		if (workers[i].alive) n++;
	}
	return n;
}


static int can_idle(void) {
	return !stopping && !pending_stop && in_flight() == 0;
}

static void disarm_idle(void) {
	idle_deadline_ms = 0;
}

static void arm_idle(void) {
	if (idle_exit_ms <= 0) return;
	if (!can_idle()) return;
	idle_deadline_ms = pi_now_ms() + idle_exit_ms;
}

static uint64_t fnv1a(uint64_t h, const void *data, size_t len) {
	const unsigned char *p = data;
	for (size_t i = 0; i < len; i++) {
		h ^= p[i];
		h *= 1099511628211ULL;
	}
	return h;
}

static uint64_t fnv1a_str(uint64_t h, const char *s) {
	return fnv1a(h, s, strlen(s));
}

static int suffix_is_source(const char *name) {
	size_t n = strlen(name);
	if (n >= 3 && strcmp(name + n - 3, ".js") == 0) return 1;
	if (n >= 4 && strcmp(name + n - 4, ".mjs") == 0) return 1;
	if (n >= 4 && strcmp(name + n - 4, ".cjs") == 0) return 1;
	if (n >= 4 && strcmp(name + n - 4, ".ts") == 0) return 1;
	return 0;
}

static int fp_add(char **files, int *n, int cap, const char *path) {
	if (!path || !path[0] || *n >= cap) return 0;
	for (int i = 0; i < *n; i++) {
		if (strcmp(files[i], path) == 0) return 0;
	}
	char *copy = strdup(path);
	if (!copy) return -1;
	files[(*n)++] = copy;
	return 0;
}

static void fp_add_dir(char **files, int *n, int cap, const char *dir) {
	DIR *d = opendir(dir);
	if (!d) return;
	struct dirent *ent;
	while ((ent = readdir(d)) != NULL) {
		if (ent->d_name[0] == '.') continue;
		if (!suffix_is_source(ent->d_name)) continue;
		char path[PI_PATH_MAX];
		int written = snprintf(path, sizeof(path), "%s/%s", dir, ent->d_name);
		if (written < 0 || (size_t)written >= sizeof(path)) continue;
		(void)fp_add(files, n, cap, path);
	}
	closedir(d);
}

static int cmp_strptr(const void *a, const void *b) {
	const char *sa = *(const char *const *)a;
	const char *sb = *(const char *const *)b;
	return strcmp(sa, sb);
}

static int compute_build_hash(uint64_t *out) {
	char *files[PI_FP_MAX_FILES];
	int n = 0;
	if (fp_add(files, &n, PI_FP_MAX_FILES, worker_bin) != 0) return -1;

	char dir[PI_PATH_MAX];
	const char *slash = strrchr(worker_bin, '/');
	if (slash && slash != worker_bin) {
		size_t len = (size_t)(slash - worker_bin);
		if (len < sizeof(dir)) {
			memcpy(dir, worker_bin, len);
			dir[len] = '\0';
			fp_add_dir(files, &n, PI_FP_MAX_FILES, dir);
			char chunks[PI_PATH_MAX];
			int written = snprintf(chunks, sizeof(chunks), "%s/chunks", dir);
			if (written > 0 && (size_t)written < sizeof(chunks)) {
				fp_add_dir(files, &n, PI_FP_MAX_FILES, chunks);
			}
		}
	}
	if (worker_addon[0]) (void)fp_add(files, &n, PI_FP_MAX_FILES, worker_addon);
	if (supervisor_exe[0]) (void)fp_add(files, &n, PI_FP_MAX_FILES, supervisor_exe);

	qsort(files, (size_t)n, sizeof(files[0]), cmp_strptr);
	uint64_t h = 14695981039346656037ULL;
	for (int i = 0; i < n; i++) {
		h = fnv1a_str(h, files[i]);
		h = fnv1a(h, ":", 1);
		struct stat st;
		if (stat(files[i], &st) == 0) {
			h = fnv1a(h, &st.st_dev, sizeof(st.st_dev));
			h = fnv1a(h, &st.st_ino, sizeof(st.st_ino));
			h = fnv1a(h, &st.st_mtim.tv_sec, sizeof(st.st_mtim.tv_sec));
			h = fnv1a(h, &st.st_mtim.tv_nsec, sizeof(st.st_mtim.tv_nsec));
			h = fnv1a(h, &st.st_size, sizeof(st.st_size));
		} else {
			/* A path that cannot be read is part of the fingerprint too, so a file
			 * that goes away or comes back counts as a change. */
			int err = errno;
			h = fnv1a(h, "!", 1);
			h = fnv1a(h, &err, sizeof(err));
		}
		h = fnv1a(h, "\n", 1);
		free(files[i]);
	}
	*out = h;
	return 0;
}

static int build_changed(void) {
	int64_t now = pi_now_ms();
	if (now - last_build_check_ms < PI_BUILD_CHECK_INTERVAL_MS) return 0;
	last_build_check_ms = now;
	uint64_t next = 0;
	if (compute_build_hash(&next) != 0) return 0;
	if (!build_hash_ok) {
		build_hash = next;
		build_hash_ok = 1;
		return 0;
	}
	if (next == build_hash) return 0;
	build_hash = next;
	return 1;
}

static int worker_idle(const pool_worker *w) {
	return w->alive && w->ready && !w->busy && !w->has_pending;
}

static pool_worker *find_idle_worker(uint64_t hint) {
	pool_worker *first = NULL;
	for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
		pool_worker *w = &workers[i];
		if (!worker_idle(w)) continue;
		if (w->last_request == hint) return w;
		if (!first) first = w;
	}
	return first;
}

static int has_ready_worker(void) {
	/* A busy worker has also finished booting. A full pool is not a failed start. */
	for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
		if (workers[i].alive && workers[i].ready) return 1;
	}
	return 0;
}

static pool_worker *alloc_slot(void) {
	for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
		if (!workers[i].alive) return &workers[i];
	}
	return NULL;
}

static void close_worker_channel(pool_worker *w) {
	pi_close_fd(&w->fd);
}

static void prewarm(void);

static void retire_worker(pool_worker *w) {
	if (!w->alive) return;
	int was_ready = w->ready;
	w->alive = 0;
	w->ready = 0;
	w->busy = 0;
	if (w->has_pending) {
		close_frame_stdio(&w->pending);
		reply_and_close(&w->pending.client_fd, PI_REPLY_BUSY);
		pi_frame_free(&w->pending);
		w->has_pending = 0;
	}
	close_worker_channel(w);
	/* Replace only a worker that actually booted: respawning one that dies before
	 * becoming ready would loop forever. */
	if (was_ready && !stopping && !pending_stop) prewarm();
	if (can_idle()) arm_idle();
}

static void reap_children(void) {
	child_exited = 0;
	for (;;) {
		int status = 0;
		pid_t pid = waitpid(-1, &status, WNOHANG);
		if (pid <= 0) break;
		for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
			if (workers[i].alive && workers[i].pid == pid) {
				retire_worker(&workers[i]);
				break;
			}
		}
	}
}

/* Retirement only unlinks the inode this process bound (dev/ino match), so it
 * needs no lock: a successor that has already rebound keeps its own socket. */
static void retire_listener(void) {
	if (!socket_owned) {
		pi_close_fd(&listen_fd);
		return;
	}
	char sock[PI_PATH_MAX];
	if (pi_daemon_sock_path(sock, sizeof(sock)) != 0) {
		socket_owned = 0;
		pi_close_fd(&listen_fd);
		return;
	}
	struct stat st;
	/* Detach only the bound inode, before closing makes it appear stale. */
	if (lstat(sock, &st) == 0 && S_ISSOCK(st.st_mode) && st.st_uid == getuid() &&
	    st.st_dev == socket_dev && st.st_ino == socket_ino) {
		(void)unlink(sock);
	}
	socket_owned = 0;
	pi_close_fd(&listen_fd);
}

static void request_stop(void) {
	if (in_flight() > 0) {
		pending_stop = 1;
		return;
	}
	if (stopping) return;
	stopping = 1;
	disarm_idle();
	retire_listener();
	for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
		if (workers[i].alive) close_worker_channel(&workers[i]);
	}
}

static int dispatch_to_worker(pool_worker *w, pi_frame *frame) {
	char err[256];
	if (pi_frame_send(w->fd, frame, err, sizeof(err)) != 0) {
		daemon_log("failed to dispatch work: %s", err);
		close_frame_stdio(frame);
		reply_and_close(&frame->client_fd, 1);
		pi_frame_free(frame);
		if (w->pid > 0) kill(w->pid, SIGTERM);
		retire_worker(w);
		return -1;
	}
	close_frame_stdio(frame);
	pi_close_fd(&frame->client_fd);
	pi_frame_free(frame);
	w->busy = 1;
	return 0;
}

static int spawn_worker(pool_worker *w) {
	int fds[2];
	if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, fds) != 0) {
		daemon_log("socketpair failed: %s", strerror(errno));
		return -1;
	}
	pid_t pid = fork();
	if (pid < 0) {
		daemon_log("fork worker failed: %s", strerror(errno));
		close(fds[0]);
		close(fds[1]);
		return -1;
	}
	if (pid == 0) {
		close(fds[0]);
		if (fds[1] != PI_WORKER_CONTROL_FD) {
			if (dup2(fds[1], PI_WORKER_CONTROL_FD) < 0) _exit(127);
			close(fds[1]);
		} else {
			int flags = fcntl(PI_WORKER_CONTROL_FD, F_GETFD);
			if (flags >= 0) (void)fcntl(PI_WORKER_CONTROL_FD, F_SETFD, flags & ~FD_CLOEXEC);
		}
		int devnull = open("/dev/null", O_RDWR | O_CLOEXEC);
		if (devnull >= 0) {
			dup2(devnull, STDIN_FILENO);
			if (devnull > 2) close(devnull);
		}
		setenv("PI_DAEMON_WORKER", "1", 1);
		setenv("PI_DAEMON_WORKER_FD", "3", 1);
		/* Workers load exactly the addon this supervisor fingerprints; a value
		 * inherited from the caller's environment never reaches them. */
		if (worker_addon[0]) setenv("PI_DAEMON_ADDON", worker_addon, 1);
		else unsetenv("PI_DAEMON_ADDON");
		if (pi_path_is_elf(worker_bin)) {
			char *args[] = { worker_bin, NULL };
			execv(worker_bin, args);
			_exit(127);
		}
		if (worker_node[0]) {
			char *args[] = { worker_node, worker_bin, NULL };
			execv(worker_node, args);
			_exit(127);
		}
		char *args[] = { (char *)"node", worker_bin, NULL };
		execvp("node", args);
		_exit(127);
	}
	close(fds[1]);
	memset(w, 0, sizeof(*w));
	w->pid = pid;
	w->fd = fds[0];
	w->alive = 1;
	w->ready = 0;
	w->busy = 0;
	w->has_pending = 0;
	w->ready_deadline_ms = pi_now_ms() + spawn_timeout_ms;
	return 0;
}

/* Keep one warm worker after a burst. Return the next actionable deadline so
 * poll cannot spin on a stale timeout when retirement is suspended. */
static int64_t shrink_workers(int64_t now) {
	while (!stopping && !pending_stop) {
		pool_worker *oldest = NULL;
		int idle = 0;
		for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
			pool_worker *w = &workers[i];
			if (!worker_idle(w)) continue;
			idle++;
			if (!oldest || w->idle_since_ms < oldest->idle_since_ms) oldest = w;
		}
		if (idle <= 1) break;
		int64_t deadline = oldest->idle_since_ms + surplus_grace_ms;
		if (deadline > now) return deadline;
		retire_worker(oldest);
	}
	return 0;
}

static int take_or_spawn(pi_frame *frame) {
	/* Order idle slots only. The worker still independently verifies the full
	 * context and process state before accepting a request. */
	uint64_t hint = fnv1a(14695981039346656037ULL, frame->payload, frame->payload_len);
	pool_worker *idle = find_idle_worker(hint);
	if (idle) {
		idle->last_request = hint;
		idle->idle_since_ms = 0;
		return dispatch_to_worker(idle, frame);
	}
	pool_worker *slot = alive_count() < worker_cap ? alloc_slot() : NULL;
	if (!slot || spawn_worker(slot) != 0) {
		close_frame_stdio(frame);
		reply_and_close(&frame->client_fd, PI_REPLY_BUSY);
		pi_frame_free(frame);
		return 0;
	}
	slot->pending = *frame;
	slot->last_request = hint;
	slot->has_pending = 1;
	slot->busy = 1;
	pi_frame_init(frame);
	return 0;
}

static void handle_worker_io(pool_worker *w) {
	char err[256];
	/* Control-channel frames are pure events: readiness, or "this run finished".
	 * The exit code reaches the client on its own connection. */
	if (pi_recv_op(w->fd, 0, NULL, err, sizeof(err)) != 0) {
		retire_worker(w);
		return;
	}
	if (!w->ready) {
		w->ready = 1;
		if (w->has_pending) {
			pi_frame pending = w->pending;
			w->has_pending = 0;
			if (dispatch_to_worker(w, &pending) != 0) return;
		} else {
			w->busy = 0;
			w->idle_since_ms = pi_now_ms();
			if (pending_stop && in_flight() == 0) request_stop();
			else if (can_idle()) arm_idle();
		}
		return;
	}
	w->busy = 0;
	w->idle_since_ms = pi_now_ms();
	if (pending_stop && in_flight() == 0) request_stop();
	else if (can_idle()) arm_idle();
}

static void handle_client(pi_frame *frame) {
	if (frame->op == PI_OP_PING) {
		reply_and_close(&frame->client_fd, has_ready_worker() ? 0 : PI_REPLY_STARTING);
		pi_frame_free(frame);
		return;
	}
	if (frame->op == PI_OP_STOP) {
		int defer = in_flight() > 0;
		if (defer) pending_stop = 1;
		reply_and_close(&frame->client_fd, defer ? PI_REPLY_STOP_DEFERRED : 0);
		pi_frame_free(frame);
		if (!defer) request_stop();
		return;
	}
	if (build_changed()) {
		/* This supervisor cannot serve the new build. Stop accepting at once so the
		 * next call starts a fresh daemon; wait for in-flight work only to reap the
		 * workers that are still running. Deferring instead would answer every call
		 * with "busy" until a long session ends, which costs a full cold start each
		 * time. */
		daemon_log("build changed on disk, retiring so the next call starts fresh");
		close_frame_stdio(frame);
		reply_and_close(&frame->client_fd, PI_REPLY_BUSY);
		pi_frame_free(frame);
		pending_stop = 1;
		retire_listener();
		if (in_flight() == 0) request_stop();
		return;
	}
	if (pending_stop || stopping || !has_ready_worker()) {
		close_frame_stdio(frame);
		reply_and_close(&frame->client_fd, PI_REPLY_BUSY);
		pi_frame_free(frame);
		return;
	}
	disarm_idle();
	(void)take_or_spawn(frame);
	if (can_idle()) arm_idle();
}

static void discard_client(pending_client *client) {
	pi_frame_free(&client->reader.frame);
	pi_close_fd(&client->fd);
}

static void read_client(pending_client *client) {
	char err[256];
	int rc = pi_read_client(client->fd, &client->reader, err, sizeof(err));
	if (rc == -2) return; /* Wait for the next POLLIN without renewing the deadline. */
	if (rc != 0) {
		if (rc != -3) daemon_log("invalid client request: %s", err);
		discard_client(client);
		return;
	}
	client->fd = -1; /* handle_client now owns the socket and all received descriptors. */
	handle_client(&client->reader.frame);
}

static void limit_wait(int *timeout, int64_t now, int64_t deadline) {
	if (deadline <= 0) return;
	int64_t remaining = deadline - now;
	if (remaining < *timeout) *timeout = remaining > 0 ? (int)remaining : 0;
}

static void prewarm(void) {
	if (alive_count() > 0 || pending_stop || stopping) return;
	pool_worker *slot = alloc_slot();
	if (!slot) return;
	if (spawn_worker(slot) != 0) {
		daemon_log("failed to prewarm a worker");
	}
}

static void shutdown_workers(void) {
	int64_t deadline = pi_now_ms() + PI_SHUTDOWN_WAIT_MS;
	for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
		if (!workers[i].alive || workers[i].pid <= 0) continue;
		(void)kill(workers[i].pid, SIGTERM);
	}
	for (;;) {
		reap_children();
		int living = 0;
		for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
			if (workers[i].alive && workers[i].pid > 0) living++;
		}
		if (living == 0) break;
		int64_t remain = deadline - pi_now_ms();
		if (remain <= 0) break;
		struct pollfd pfd = { .fd = -1, .events = 0 };
		(void)poll(&pfd, 0, remain > 50 ? 50 : (int)remain);
	}
	for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
		if (!workers[i].alive || workers[i].pid <= 0) continue;
		(void)kill(workers[i].pid, SIGKILL);
		(void)waitpid(workers[i].pid, NULL, 0);
		retire_worker(&workers[i]);
	}
}

static void cleanup_and_exit(int code) {
	stopping = 1;
	disarm_idle();
	retire_listener();
	for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
		if (workers[i].alive) close_worker_channel(&workers[i]);
	}
	shutdown_workers();
	_exit(code);
}

void pi_supervisor_run(const char *node_path, const char *real_bin, const char *addon_path) {
	if (!real_bin || !real_bin[0]) _exit(127);
	/* PI_REAL_BIN can be relative. Resolve it before detaching from the
	 * launch directory, which may disappear between client requests. */
	if (real_bin[0] == '/') {
		if (strlen(real_bin) >= sizeof(worker_bin)) _exit(127);
		memcpy(worker_bin, real_bin, strlen(real_bin) + 1);
	} else if (!realpath(real_bin, worker_bin)) {
		_exit(127);
	}
	if (chdir("/") != 0) _exit(127);
	worker_node[0] = '\0';
	worker_addon[0] = '\0';
	if (node_path && node_path[0]) {
		if (strlen(node_path) >= sizeof(worker_node)) _exit(127);
		memcpy(worker_node, node_path, strlen(node_path) + 1);
	}
	if (addon_path && addon_path[0]) {
		if (strlen(addon_path) >= sizeof(worker_addon)) _exit(127);
		memcpy(worker_addon, addon_path, strlen(addon_path) + 1);
	}
	/* Resolved once: after the binary is replaced on disk, /proc/self/exe names the
	 * deleted inode, while this path names the file now installed there. */
	supervisor_exe[0] = '\0';
	ssize_t exe_len = readlink("/proc/self/exe", supervisor_exe, sizeof(supervisor_exe) - 1);
	supervisor_exe[exe_len > 0 ? exe_len : 0] = '\0';

	worker_cap = pi_parse_int(getenv("PI_DAEMON_MAX"), PI_WORKER_CAP_DEFAULT, 1, PI_WORKER_CAP_MAX);
	idle_exit_ms = pi_parse_int(getenv("PI_DAEMON_IDLE_MS"), PI_IDLE_EXIT_MS_DEFAULT, 0, 86400000);
	spawn_timeout_ms = pi_parse_int(getenv("PI_DAEMON_TIMEOUT_MS"), PI_SPAWN_TIMEOUT_MS_DEFAULT, 1, 300000);
	/* 0 keeps every worker warm, which is what a long burst of calls wants. */
	surplus_grace_ms = pi_parse_int(getenv("PI_DAEMON_SURPLUS_MS"), PI_SURPLUS_GRACE_MS_DEFAULT, 0, PI_SURPLUS_GRACE_MS_MAX);

	for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
		workers[i].fd = -1;
		workers[i].alive = 0;
	}

	struct sigaction sa;
	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_stop_signal;
	sigemptyset(&sa.sa_mask);
	sa.sa_flags = 0;
	sigaction(SIGINT, &sa, NULL);
	sigaction(SIGTERM, &sa, NULL);
	sigaction(SIGHUP, &sa, NULL);
	sa.sa_handler = on_child_signal;
	sa.sa_flags = SA_RESTART;
	sigaction(SIGCHLD, &sa, NULL);

	char sock[PI_PATH_MAX];
	char err[512];
	if (pi_daemon_sock_path(sock, sizeof(sock)) != 0) {
		daemon_log("cannot resolve socket path");
		_exit(127);
	}
	listen_fd = pi_listen_unix(sock, err, sizeof(err));
	if (listen_fd < 0) {
		daemon_log("listen failed: %s", err);
		_exit(127);
	}
	struct stat bound;
	if (lstat(sock, &bound) != 0 || !S_ISSOCK(bound.st_mode) || bound.st_uid != getuid()) {
		pi_close_fd(&listen_fd);
		_exit(127);
	}
	socket_dev = bound.st_dev;
	socket_ino = bound.st_ino;
	socket_owned = 1;
	uint64_t initial = 0;
	if (compute_build_hash(&initial) == 0) {
		build_hash = initial;
		build_hash_ok = 1;
	}
	last_build_check_ms = pi_now_ms();
	arm_idle();
	prewarm();
	pending_client clients[PI_PENDING_CLIENT_CAP];
	for (int i = 0; i < PI_PENDING_CLIENT_CAP; i++) clients[i].fd = -1;

	while (!stopping) {
		if (stop_requested) {
			stop_requested = 0;
			request_stop();
			if (stopping) break;
		}
		if (child_exited) reap_children();
		int64_t now = pi_now_ms();
		for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
			pool_worker *w = &workers[i];
			if (!w->alive || w->ready || w->ready_deadline_ms <= 0) continue;
			if (now < w->ready_deadline_ms) continue;
			daemon_log("worker did not become ready");
			if (w->pid > 0) (void)kill(w->pid, SIGTERM);
			retire_worker(w);
		}
		int64_t shrink_deadline = shrink_workers(now);
		/* A failed first boot must not leave a live listener reporting success. */
		if (!alive_count()) cleanup_and_exit(1);
		if (pending_stop && in_flight() == 0) {
			request_stop();
			break;
		}
		if (idle_deadline_ms > 0 && pi_now_ms() >= idle_deadline_ms && can_idle()) {
			daemon_log("idle, exiting; the next call starts a fresh one");
			request_stop();
			break;
		}

		/* Stable slots keep the poll result mapped to its owner. poll ignores fd=-1. */
		struct pollfd pfds[1 + PI_WORKER_CAP_MAX + PI_PENDING_CLIENT_CAP];
		struct pollfd *worker_fds = pfds + 1;
		struct pollfd *client_fds = worker_fds + PI_WORKER_CAP_MAX;
		int timeout = PI_ACCEPT_POLL_MS;
		now = pi_now_ms();
		limit_wait(&timeout, now, idle_deadline_ms);
		limit_wait(&timeout, now, shrink_deadline);
		for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
			pool_worker *w = &workers[i];
			worker_fds[i] = (struct pollfd){ .fd = w->fd, .events = POLLIN };
			if (w->alive && !w->ready) limit_wait(&timeout, now, w->ready_deadline_ms);
		}
		pending_client *slot = NULL;
		for (int i = 0; i < PI_PENDING_CLIENT_CAP; i++) {
			pending_client *c = &clients[i];
			if (c->fd >= 0 && c->deadline_ms <= now) discard_client(c);
			if (c->fd < 0) slot = c;
			else limit_wait(&timeout, now, c->deadline_ms);
			client_fds[i] = (struct pollfd){ .fd = c->fd, .events = POLLIN };
		}
		pfds[0] = (struct pollfd){ .fd = slot ? listen_fd : -1, .events = POLLIN };
		int pr = poll(pfds, sizeof(pfds) / sizeof(pfds[0]), timeout);
		if (pr < 0) {
			if (errno == EINTR) continue;
			daemon_log("poll failed: %s", strerror(errno));
			break;
		}

		for (int i = 0; i < PI_WORKER_CAP_MAX; i++) {
			if (worker_fds[i].revents && workers[i].alive) handle_worker_io(&workers[i]);
		}
		for (int i = 0; i < PI_PENDING_CLIENT_CAP && !stopping; i++) {
			if (!client_fds[i].revents) continue;
			if (pi_now_ms() >= clients[i].deadline_ms) discard_client(&clients[i]);
			else read_client(&clients[i]);
		}
		if (listen_fd < 0 || !slot || !pfds[0].revents) continue;
		if (!(pfds[0].revents & POLLIN)) break;
		int fd = pi_accept_client(listen_fd, err, sizeof(err));
		if (fd < 0) {
			if (errno != EINTR && errno != EAGAIN) daemon_log("accept failed: %s", err);
			continue;
		}
		*slot = (pending_client){ .fd = fd, .deadline_ms = pi_now_ms() + PI_CLIENT_READ_TIMEOUT_MS };
		read_client(slot);
	}
	for (int i = 0; i < PI_PENDING_CLIENT_CAP; i++) {
		if (clients[i].fd >= 0) discard_client(&clients[i]);
	}
	cleanup_and_exit(0);
}
