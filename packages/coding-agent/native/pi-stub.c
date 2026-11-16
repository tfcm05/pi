#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "pi-protocol.h"
#include "pi-supervisor.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef PI_VERSION
#define PI_VERSION "0.0.0"
#endif

#ifndef PI_REAL_BIN_DEFAULT
#define PI_REAL_BIN_DEFAULT ""
#endif

#ifndef PI_NODE_DEFAULT
#define PI_NODE_DEFAULT ""
#endif

static volatile sig_atomic_t interrupt_sig = 0;
static volatile sig_atomic_t interrupt_again = 0;
static volatile sig_atomic_t winch_pending = 0;

/* Only set a flag; sending a protocol frame is not async-signal-safe and
 * happens in the wait loop. A second interrupting signal after the first
 * was recorded asks the wait loop to detach. */
static void on_interrupt_signal(int sig) {
	if (interrupt_sig) interrupt_again = 1;
	interrupt_sig = sig;
}

static void on_winch_signal(int sig) {
	(void)sig;
	winch_pending = 1;
}

static void die(int code, const char *msg) {
	fprintf(stderr, "pi: %s\n", msg);
	exit(code);
}

static void dief(int code, const char *prefix, const char *detail) {
	if (detail && detail[0]) fprintf(stderr, "pi: %s: %s\n", prefix, detail);
	else fprintf(stderr, "pi: %s\n", prefix);
	exit(code);
}

static const char *sock_path_error(void) {
	if (errno == EINVAL) return "PI_DAEMON_SOCK 必须是绝对路径，且不能位于 / 下";
	return strerror(errno);
}

static int cwd_is_usable(void) {
	char buf[PI_PATH_MAX];
	return getcwd(buf, sizeof(buf)) != NULL;
}

static int same_path(const char *a, const char *b) {
	struct stat sa, sb;
	if (stat(a, &sa) != 0 || stat(b, &sb) != 0) return 0;
	return sa.st_dev == sb.st_dev && sa.st_ino == sb.st_ino;
}

static int resolve_self(char *buf, size_t buflen) {
	ssize_t n = readlink("/proc/self/exe", buf, buflen - 1);
	if (n <= 0 || (size_t)n >= buflen - 1) return -1;
	buf[n] = '\0';
	return 0;
}

static int join_dir(char *buf, size_t buflen, const char *file, const char *name) {
	char tmp[PI_PATH_MAX];
	size_t len = strlen(file);
	if (len >= sizeof(tmp)) return -1;
	memcpy(tmp, file, len + 1);
	char *slash = strrchr(tmp, '/');
	if (!slash) {
		if (snprintf(buf, buflen, "%s", name) < 0 || strlen(name) >= buflen) return -1;
		return 0;
	}
	*slash = '\0';
	int n = snprintf(buf, buflen, "%s/%s", tmp, name);
	if (n < 0 || (size_t)n >= buflen) return -1;
	return 0;
}

static int copy_path(char *buf, size_t buflen, const char *src) {
	if (!src || !src[0] || strlen(src) + 1 > buflen) return -1;
	memcpy(buf, src, strlen(src) + 1);
	return 0;
}

/*
 * Runtime paths, in the order every lookup below applies:
 *   1. PI_NODE / PI_REAL_BIN, used as given: a relative PI_NODE or a missing
 *      PI_REAL_BIN is an error, not a fall-through
 *   2. the sidecar `pi-stub.conf` beside this executable (or at PI_STUB_CONFIG),
 *      written at install time; keys node, real_bin, addon
 *   3. the path baked in at compile time (node, real_bin)
 *   4. bundle/cli.js, cli.js, pi-real beside this executable (real_bin only)
 *   5. PATH (node only)
 * Steps 2-4 are validated before use, so a stale sidecar entry or an uninstalled
 * Node version falls through instead of leaving the entry point unusable. The
 * addon path comes only from the sidecar.
 */
#define PI_STUB_CONFIG_NAME "pi-stub.conf"

static void tried_add(char *tried, size_t tried_len, const char *what) {
	if (!tried || tried_len == 0 || !what || !what[0]) return;
	size_t used = strlen(tried);
	if (used + 1 >= tried_len) return;
	snprintf(tried + used, tried_len - used, "%s%s", used > 0 ? "\343\200\201" : "", what);
}

/* The sidecar may point at programs, so it is only honored when this user owns it
 * and nobody else can write it. */
static int stub_config_trusted(const char *path) {
	struct stat st;
	if (lstat(path, &st) != 0) return 0;
	if (!S_ISREG(st.st_mode)) return 0;
	if (st.st_uid != getuid()) return 0;
	if (st.st_mode & 0022) return 0;
	return 1;
}

static int stub_config_path(char *buf, size_t buflen) {
	const char *explicit_path = getenv("PI_STUB_CONFIG");
	if (explicit_path && explicit_path[0]) {
		if (explicit_path[0] != '/') return -1;
		if (!stub_config_trusted(explicit_path)) return -1;
		return copy_path(buf, buflen, explicit_path);
	}
	char self[PI_PATH_MAX];
	if (resolve_self(self, sizeof(self)) != 0) return -1;
	if (join_dir(buf, buflen, self, PI_STUB_CONFIG_NAME) != 0) return -1;
	if (!stub_config_trusted(buf)) return -1;
	return 0;
}

/* Read one absolute-path value out of the sidecar. Returns 0 when found. */
static int stub_config_lookup(const char *key, char *out, size_t outlen) {
	char path[PI_PATH_MAX];
	if (stub_config_path(path, sizeof(path)) != 0) return -1;
	FILE *file = fopen(path, "r");
	if (!file) return -1;
	char *line = NULL;
	size_t cap = 0;
	int found = -1;
	while (getline(&line, &cap, file) >= 0) {
		char *name = line;
		while (*name == ' ' || *name == '\t') name++;
		if (!*name || *name == '#' || *name == '\n') continue;
		char *equals = strchr(name, '=');
		if (!equals) continue;
		*equals = '\0';
		for (char *end = equals; end > name && (end[-1] == ' ' || end[-1] == '\t'); end--) end[-1] = '\0';
		if (strcmp(name, key) != 0) continue;
		char *value = equals + 1;
		while (*value == ' ' || *value == '\t') value++;
		size_t len = strlen(value);
		while (len > 0 && (value[len - 1] == '\n' || value[len - 1] == '\r' || value[len - 1] == ' ' ||
		                   value[len - 1] == '\t')) {
			value[--len] = '\0';
		}
		/* A relative value would depend on the caller's cwd. */
		if (value[0] == '/' && copy_path(out, outlen, value) == 0) found = 0;
		break;
	}
	free(line);
	fclose(file);
	return found;
}

static int resolve_real_bin(char *buf, size_t buflen, char *tried, size_t tried_len) {
	const char *env = getenv("PI_REAL_BIN");
	if (env && env[0]) return copy_path(buf, buflen, env);

	char candidate[PI_PATH_MAX];
	candidate[0] = '\0';
	if (stub_config_lookup("real_bin", candidate, sizeof(candidate)) == 0 && access(candidate, F_OK) == 0) {
		return copy_path(buf, buflen, candidate);
	}
	tried_add(tried, tried_len, candidate[0] == '/' ? candidate : PI_STUB_CONFIG_NAME);

	/* Prefer the baked absolute path over a same-directory cli.js, which can
	 * shadow the installed bundle after the stub is copied to ~/.local/bin. */
	if (PI_REAL_BIN_DEFAULT[0] && access(PI_REAL_BIN_DEFAULT, F_OK) == 0) {
		return copy_path(buf, buflen, PI_REAL_BIN_DEFAULT);
	}
	tried_add(tried, tried_len, PI_REAL_BIN_DEFAULT);

	char self[PI_PATH_MAX];
	if (resolve_self(self, sizeof(self)) == 0) {
		static const char *relatives[] = { "bundle/cli.js", "cli.js", "pi-real", NULL };
		for (int i = 0; relatives[i]; i++) {
			if (join_dir(buf, buflen, self, relatives[i]) == 0 && access(buf, F_OK) == 0) return 0;
		}
	}
	return -1;
}

/* Returns 0 with an absolute path in `buf`, -2 for a malformed PI_NODE, or -1 to
 * let the caller exec `node` from PATH. */
static int resolve_node(char *buf, size_t buflen, char *tried, size_t tried_len) {
	const char *n = getenv("PI_NODE");
	if (n && n[0]) {
		if (n[0] != '/') return -2; /* must be absolute */
		return copy_path(buf, buflen, n);
	}

	char candidate[PI_PATH_MAX];
	candidate[0] = '\0';
	if (stub_config_lookup("node", candidate, sizeof(candidate)) == 0 && access(candidate, X_OK) == 0) {
		return copy_path(buf, buflen, candidate);
	}
	tried_add(tried, tried_len, candidate[0] == '/' ? candidate : PI_STUB_CONFIG_NAME);

	if (PI_NODE_DEFAULT[0] == '/' && access(PI_NODE_DEFAULT, X_OK) == 0) {
		return copy_path(buf, buflen, PI_NODE_DEFAULT);
	}
	tried_add(tried, tried_len, PI_NODE_DEFAULT);
	tried_add(tried, tried_len, "PATH 中的 node");
	return -1;
}

static void die_missing(const char *what, const char *env_name, const char *tried) {
	fprintf(stderr, "pi: 找不到 %s。试过：%s。设置 %s 覆盖，或重新运行 scripts/install-global.sh\n", what,
	        tried[0] ? tried : "（无候选）", env_name);
	exit(127);
}

static void exec_real(int argc, char **argv) {
	char real_tried[1024] = "";
	char real[PI_PATH_MAX];
	if (resolve_real_bin(real, sizeof(real), real_tried, sizeof(real_tried)) != 0) {
		tried_add(real_tried, sizeof(real_tried), "<入口同目录>/bundle/cli.js");
		die_missing("JS 入口", "PI_REAL_BIN", real_tried);
	}
	if (access(real, F_OK) != 0) dief(127, "找不到 JS 入口", real);
	if (same_path(real, "/proc/self/exe")) die(127, "PI_REAL_BIN 不能指向入口存根本身");

	char node_tried[1024] = "";
	char node[PI_PATH_MAX];
	int node_rc = 0;
	if (!pi_path_is_elf(real)) {
		node_rc = resolve_node(node, sizeof(node), node_tried, sizeof(node_tried));
		if (node_rc == -2) die(127, "PI_NODE 必须是绝对路径");
	}

	if (pi_path_is_elf(real)) {
		char **newargv = calloc((size_t)argc + 1, sizeof(char *));
		if (!newargv) die(127, "内存不足");
		newargv[0] = real;
		for (int i = 1; i < argc; i++) newargv[i] = argv[i];
		execv(real, newargv);
		fprintf(stderr, "pi: exec %s: %s\n", real, strerror(errno));
		exit(127);
	}

	char **newargv = calloc((size_t)argc + 2, sizeof(char *));
	if (!newargv) die(127, "内存不足");
	newargv[0] = node_rc == 0 ? node : (char *)"node";
	newargv[1] = real;
	for (int i = 1; i < argc; i++) newargv[i + 1] = argv[i];
	if (node_rc == 0) {
		execv(newargv[0], newargv);
		fprintf(stderr, "pi: exec %s %s: %s\n", newargv[0], real, strerror(errno));
		exit(127);
	}
	execvp("node", newargv);
	die_missing("Node 运行时", "PI_NODE", node_tried);
}

static void collect_env(pi_request *req) {
	size_t n = 0;
	for (char **p = environ; p && *p; p++) n++;
	req->envc = (uint32_t)n;
	if (n == 0) {
		req->envp = NULL;
		return;
	}
	req->envp = calloc(n, sizeof(char *));
	if (!req->envp) die(127, "内存不足");
	for (size_t i = 0; i < n; i++) {
		req->envp[i] = environ[i]; /* borrowed; not freed by a special path */
	}
}

/* Borrowed env pointers must not be freed. */
static void release_borrowed_env(pi_request *req) {
	free(req->envp);
	req->envp = NULL;
	req->envc = 0;
	req->cwd = NULL;
	req->argv = NULL;
	req->argc = 0;
	req->stdin_fd = -1;
	req->stdout_fd = -1;
	req->stderr_fd = -1;
	req->client_fd = -1;
}

static int try_connect(char *err, size_t errlen) {
	char sock[PI_PATH_MAX];
	if (pi_daemon_sock_path(sock, sizeof(sock)) != 0) {
		snprintf(err, errlen, "无法解析套接字路径: %s", sock_path_error());
		return -1;
	}
	return pi_connect_unix(sock, err, errlen);
}


static int ping_daemon(int fd, pid_t *pid, char *err, size_t errlen);

/* Redirect stdio so a detached waiter or daemon child cannot write
 * to the client's terminal after this process has exec'd the real CLI. */
static void redirect_detached_stdio(void) {
	int devnull = open("/dev/null", O_RDWR | O_CLOEXEC);
	if (devnull < 0) return;
	dup2(devnull, STDIN_FILENO);
	const char *log = getenv("PI_DAEMON_LOG");
	if (log && log[0]) {
		int lfd = open(log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
		if (lfd >= 0) {
			dup2(lfd, STDOUT_FILENO);
			dup2(lfd, STDERR_FILENO);
			if (lfd > 2) close(lfd);
		} else {
			dup2(devnull, STDOUT_FILENO);
			dup2(devnull, STDERR_FILENO);
		}
	} else {
		dup2(devnull, STDOUT_FILENO);
		dup2(devnull, STDERR_FILENO);
	}
	if (devnull > 2) close(devnull);
}


static void close_inherited_fds(void) {
	DIR *dir = opendir("/proc/self/fd");
	if (!dir) {
		long max = sysconf(_SC_OPEN_MAX);
		if (max < 0 || max > 1024) max = 1024;
		for (int fd = 3; fd < max; fd++) close(fd);
		return;
	}
	int dir_fd = dirfd(dir);
	struct dirent *ent;
	while ((ent = readdir(dir)) != NULL) {
		if (ent->d_name[0] == '.') continue;
		char *end = NULL;
		long fd = strtol(ent->d_name, &end, 10);
		if (end == ent->d_name || (end && *end) || fd < 3 || fd == dir_fd) continue;
		close((int)fd);
	}
	closedir(dir);
}

static void release_daemon_lock(int *lock_fd) {
	if (!lock_fd || *lock_fd < 0) return;
	pi_unlock_daemon(*lock_fd);
	*lock_fd = -1;
}

static int supervisor_start_failed(int status, char *err, size_t errlen) {
	if (WIFEXITED(status)) {
		snprintf(err, errlen, "守护进程启动失败，退出码 %d", WEXITSTATUS(status));
	} else if (WIFSIGNALED(status)) {
		snprintf(err, errlen, "守护进程启动失败，信号 %d", WTERMSIG(status));
	} else {
		snprintf(err, errlen, "守护进程启动失败");
	}
	return -1;
}

static int spawn_daemon(int *lock_fd, char *err, size_t errlen) {
	char real_tried[1024] = "";
	char real[PI_PATH_MAX];
	if (resolve_real_bin(real, sizeof(real), real_tried, sizeof(real_tried)) != 0) {
		tried_add(real_tried, sizeof(real_tried), "<入口同目录>/bundle/cli.js");
		snprintf(err, errlen, "找不到 JS 入口。试过：%s。设置 PI_REAL_BIN 覆盖，或重新运行 scripts/install-global.sh",
		         real_tried);
		release_daemon_lock(lock_fd);
		return -1;
	}
	if (access(real, F_OK) != 0) {
		snprintf(err, errlen, "找不到 JS 入口");
		release_daemon_lock(lock_fd);
		return -1;
	}
	if (same_path(real, "/proc/self/exe")) {
		snprintf(err, errlen, "PI_REAL_BIN 不能指向入口存根本身");
		release_daemon_lock(lock_fd);
		return -1;
	}

	char sock[PI_PATH_MAX];
	if (pi_daemon_sock_path(sock, sizeof(sock)) != 0) {
		snprintf(err, errlen, "无法解析套接字路径: %s", sock_path_error());
		release_daemon_lock(lock_fd);
		return -1;
	}
	if (pi_prepare_daemon_dir(err, errlen) != 0) {
		release_daemon_lock(lock_fd);
		return -1;
	}
	pid_t pid = fork();
	if (pid < 0) {
		snprintf(err, errlen, "无法 fork 守护进程: %s", strerror(errno));
		release_daemon_lock(lock_fd);
		return -1;
	}
	if (pid == 0) {
		if (setsid() < 0) _exit(127);
		redirect_detached_stdio();
		setenv("PI_DAEMON_SOCK", sock, 1);
		/* The supervisor must not try to reconnect to itself as a client. */
		unsetenv("PI_DAEMON");
		char addon[PI_PATH_MAX];
		addon[0] = '\0';
		if (stub_config_lookup("addon", addon, sizeof(addon)) != 0 || access(addon, F_OK) != 0) addon[0] = '\0';
		char node[PI_PATH_MAX];
		node[0] = '\0';
		char node_tried[1024] = "";
		int node_rc = 0;
		if (!pi_path_is_elf(real)) {
			node_rc = resolve_node(node, sizeof(node), node_tried, sizeof(node_tried));
			if (node_rc == -2) _exit(127);
			if (node_rc != 0) node[0] = '\0';
		}
		close_inherited_fds();
		pi_supervisor_run(node[0] ? node : NULL, real, addon[0] ? addon : NULL);
		_exit(127);
	}

	int64_t timeout = pi_parse_int(getenv("PI_DAEMON_TIMEOUT_MS"), PI_SPAWN_TIMEOUT_MS_DEFAULT, 1, 300000);
	int64_t start = pi_now_ms();
	int64_t deadline = start + timeout;
	char conn_err[256];
	/* The lock only serializes starters; readiness is the PING below, which also
	 * detects a child that died before binding. */
	for (;;) {
		int64_t elapsed = pi_now_ms() - start;
		if (elapsed < 0) elapsed = 0;
		if (elapsed > timeout) break;
		int status = 0;
		pid_t ended = waitpid(pid, &status, WNOHANG);
		if (ended == pid) return supervisor_start_failed(status, err, errlen);
		int fd = try_connect(conn_err, sizeof(conn_err));
		if (fd >= 0) {
			/* A successful connect is not enough: the accept loop may not
			 * be running yet. PING is the readiness check, bounded by the
			 * remaining spawn timeout. */
			int64_t remain = deadline - pi_now_ms();
			if (remain < 20) remain = 20;
			struct timeval tv = {
				.tv_sec = (time_t)(remain / 1000),
				.tv_usec = (suseconds_t)((remain % 1000) * 1000),
			};
			(void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
			(void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
			int ready = ping_daemon(fd, NULL, conn_err, sizeof(conn_err));
			close(fd);
			if (ready == 0) {
				release_daemon_lock(lock_fd);
				return 0;
			}
		} else {
			usleep(20 * 1000);
		}
	}
	release_daemon_lock(lock_fd);
	snprintf(err, errlen, "等待守护进程就绪超时");
	return -1;
}

static int connect_or_spawn(int spawn_if_needed, char *err, size_t errlen) {
	int fd = try_connect(err, errlen);
	if (fd >= 0) return fd;
	if (!spawn_if_needed) return -1;

	char dir[PI_PATH_MAX];
	if (pi_daemon_dir_path(dir, sizeof(dir)) != 0) {
		snprintf(err, errlen, "无法解析守护进程目录: %s", sock_path_error());
		return -1;
	}
	if (pi_prepare_daemon_dir(err, errlen) != 0) return -1;
	int lock = pi_lock_daemon(dir, err, errlen);
	if (lock < 0) return -1;

	fd = try_connect(err, errlen);
	if (fd >= 0) {
		pi_unlock_daemon(lock);
		return fd;
	}
	if (spawn_daemon(&lock, err, errlen) != 0) {
		release_daemon_lock(&lock);
		return -1;
	}
	fd = try_connect(err, errlen);
	release_daemon_lock(&lock);
	return fd;
}

/* Detached waiter that takes the exclusive lock, replaces a stale socket at
 * most once, and waits for readiness. The caller only reaps the short-lived
 * intermediate process and does not wait for the daemon. */
static int spawn_daemon_background(char *err, size_t errlen) {
	pid_t pid = fork();
	if (pid < 0) {
		snprintf(err, errlen, "无法 fork 守护进程: %s", strerror(errno));
		return -1;
	}
	if (pid > 0) {
		int status = 0;
		while (waitpid(pid, &status, 0) < 0) {
			if (errno == EINTR) continue;
			break;
		}
		return 0;
	}
	if (setsid() < 0) _exit(127);
	pid_t waiter = fork();
	if (waiter < 0) _exit(127);
	if (waiter > 0) _exit(0);

	redirect_detached_stdio();
	char werr[512];
	char dir[PI_PATH_MAX];
	if (pi_daemon_dir_path(dir, sizeof(dir)) != 0) _exit(127);
	if (pi_prepare_daemon_dir(werr, sizeof(werr)) != 0) _exit(127);
	int lock = pi_lock_daemon(dir, werr, sizeof(werr));
	if (lock < 0) _exit(127);
	int fd = try_connect(werr, sizeof(werr));
	if (fd >= 0) {
		close(fd);
		pi_unlock_daemon(lock);
		_exit(0);
	}
	int rc = spawn_daemon(&lock, werr, sizeof(werr));
	release_daemon_lock(&lock);
	_exit(rc == 0 ? 0 : 127);
}

static int ping_daemon(int fd, pid_t *pid, char *err, size_t errlen) {
	if (pi_send_op(fd, PI_OP_PING, err, errlen) != 0) return -1;
	int32_t code = 1;
	if (pi_recv_reply(fd, &code, err, errlen) != 0) {
		/* A listener that closes without replying is usually a daemon left over
		 * from an older build, which cannot read the current frame format. */
		char why[256];
		snprintf(why, sizeof(why), "%s", err);
		snprintf(err, errlen, "%s（若是旧版本 daemon 残留，先 pi daemon stop 或 kill 掉它）", why);
		return -1;
	}
	if (code != 0) {
		snprintf(err, errlen, "守护进程 ping 失败，退出码 %d", (int)code);
		return -1;
	}
	if (pid && pi_peer_pid(fd, pid, err, errlen) != 0) return -1;
	return 0;
}

static int instance_pid(const char *sock, pid_t *pid, char *err, size_t errlen) {
	int fd = pi_connect_unix(sock, err, errlen);
	if (fd < 0) return -1;
	int rc = ping_daemon(fd, pid, err, errlen);
	close(fd);
	return rc;
}

static int cmd_status(void) {
	char err[512];
	char sock[PI_PATH_MAX];
	if (pi_daemon_sock_path(sock, sizeof(sock)) != 0) {
		printf("未运行\n");
		return 1;
	}
	pid_t pid = 0;
	if (instance_pid(sock, &pid, err, sizeof(err)) != 0) {
		printf("未运行\n");
		return 1;
	}
	printf("运行中 pid=%ld sock=%s\n", (long)pid, sock);
	return 0;
}

static int cmd_start(void) {
	char err[512];
	char sock[PI_PATH_MAX];
	if (pi_daemon_sock_path(sock, sizeof(sock)) != 0) dief(1, "无法解析套接字路径", sock_path_error());
	pid_t pid = 0;
	if (instance_pid(sock, &pid, err, sizeof(err)) == 0) {
		printf("守护进程已在运行 pid=%ld sock=%s\n", (long)pid, sock);
		return 0;
	}
	int fd = connect_or_spawn(1, err, sizeof(err));
	if (fd < 0) dief(1, "无法启动守护进程", err);
	close(fd);
	if (instance_pid(sock, &pid, err, sizeof(err)) != 0) {
		dief(1, "守护进程已启动但未响应", err);
	}
	printf("已启动 pid=%ld sock=%s\n", (long)pid, sock);
	return 0;
}

static int cmd_stop(void) {
	char err[512];
	char sock[PI_PATH_MAX];
	if (pi_daemon_sock_path(sock, sizeof(sock)) != 0) {
		printf("守护进程未运行\n");
		return 0;
	}
	int fd = pi_connect_unix(sock, err, sizeof(err));
	if (fd < 0) {
		printf("守护进程未运行\n");
		return 0;
	}
	if (pi_send_op(fd, PI_OP_STOP, err, sizeof(err)) != 0) {
		close(fd);
		printf("守护进程未运行\n");
		return 0;
	}
	int32_t code = 1;
	pid_t pid = 0;
	(void)pi_peer_pid(fd, &pid, err, sizeof(err));
	if (pi_recv_reply(fd, &code, err, sizeof(err)) != 0) {
		close(fd);
		printf("已停止\n");
		return 0;
	}
	close(fd);
	if (code == PI_REPLY_STOP_DEFERRED) {
		printf("已请求停止 pid=%ld，当前请求结束后退出\n", (long)pid);
	} else {
		printf("已停止 pid=%ld\n", (long)pid);
	}
	return 0;
}

static int cmd_daemon(int argc, char **argv) {
	const char *sub = argc >= 3 ? argv[2] : "help";
	if (strcmp(sub, "start") == 0) return cmd_start();
	if (strcmp(sub, "stop") == 0) return cmd_stop();
	if (strcmp(sub, "status") == 0) return cmd_status();
	if (strcmp(sub, "help") == 0 || strcmp(sub, "--help") == 0 || strcmp(sub, "-h") == 0) {
		fputs(
			"用法:\n"
			"  pi daemon start    启动守护进程\n"
			"  pi daemon stop     停止守护进程\n"
			"  pi daemon status   查看守护进程状态\n",
			stdout);
		return 0;
	}
	fprintf(stderr, "pi: 未知的 daemon 子命令: %s\n", sub);
	fputs("用法: pi daemon start|stop|status\n", stderr);
	return 2;
}

/* A socket that exists but is not ours, or is group/other accessible, is
 * not a "not ready" case. Keep failing closed instead of exec'ing. */
/* Sends one run request to a connected daemon.
 * Returns 0 when it ran the request (reply code in *out_code), 1 when the
 * daemon is at capacity, and never returns on a transport failure. */
static int serve_on(int fd, int argc, char **argv, char *cwd, int32_t *out_code) {
	char err[512];
	pi_request req;
	pi_request_init(&req);
	req.op = PI_OP_RUN;
	req.cwd = cwd;
	req.argc = (uint32_t)(argc > 1 ? argc - 1 : 0);
	req.argv = argc > 1 ? &argv[1] : NULL;
	collect_env(&req);
	req.stdin_fd = STDIN_FILENO;
	req.stdout_fd = STDOUT_FILENO;
	req.stderr_fd = STDERR_FILENO;

	if (pi_send_run(fd, &req, err, sizeof(err)) != 0) {
		release_borrowed_env(&req);
		close(fd);
		dief(1, "无法发送请求", err);
	}
	release_borrowed_env(&req);

	/* SIGWINCH is sent on this connection so the worker serving the request
	 * can resize; process-killing signals send a per-request interrupt. */
	struct sigaction sa;
	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_interrupt_signal;
	sigemptyset(&sa.sa_mask);
	sa.sa_flags = 0;
	sigaction(SIGINT, &sa, NULL);
	sigaction(SIGTERM, &sa, NULL);
	sigaction(SIGHUP, &sa, NULL);
	sigaction(SIGQUIT, &sa, NULL);
	sa.sa_handler = on_winch_signal;
	sigaction(SIGWINCH, &sa, NULL);

	int sent_interrupt = 0;
	int32_t code = 1;
	for (;;) {
		if (interrupt_again) {
			/* Second signal: leave the request running in the daemon and exit. */
			close(fd);
			*out_code = 128 + interrupt_sig;
			return 0;
		}
		if (interrupt_sig && !sent_interrupt) {
			char ierr[256];
			if (pi_send_op(fd, PI_OP_INTERRUPT, ierr, sizeof(ierr)) == 0) sent_interrupt = 1;
			else sent_interrupt = -1;
		}
		if (winch_pending) {
			char werr[256];
			winch_pending = 0;
			(void)pi_send_op(fd, PI_OP_WINCH, werr, sizeof(werr));
		}
		struct pollfd pfd = { .fd = fd, .events = POLLIN };
		int pr = poll(&pfd, 1, 50);
		if (pr < 0) {
			if (errno == EINTR) continue;
			close(fd);
			if (interrupt_sig) {
				*out_code = 128 + interrupt_sig;
				return 0;
			}
			dief(1, "守护进程在请求完成前断开", strerror(errno));
		}
		if (pr == 0) continue;
		if (pfd.revents & POLLIN) {
			if (pi_recv_reply(fd, &code, err, sizeof(err)) != 0) {
				close(fd);
				if (interrupt_sig) {
					*out_code = 128 + interrupt_sig;
					return 0;
				}
				dief(1, "守护进程在请求完成前断开", err);
			}
			break;
		}
		if (pfd.revents & (POLLHUP | POLLERR | POLLNVAL)) {
			close(fd);
			if (interrupt_sig) {
				*out_code = 128 + interrupt_sig;
				return 0;
			}
			dief(1, "守护进程在请求完成前断开", "连接已关闭");
		}
	}
	close(fd);
	*out_code = code;
	return code == PI_REPLY_BUSY ? 1 : 0;
}

static int run_via_daemon(int argc, char **argv) {
	char cwd[PI_PATH_MAX];
	if (!getcwd(cwd, sizeof(cwd))) {
		/* Keep the real CLI's deleted-cwd error. */
		exec_real(argc, argv);
		return 127;
	}

	char sock[PI_PATH_MAX];
	char err[512];
	if (pi_daemon_sock_path(sock, sizeof(sock)) != 0) {
		dief(1, "无法解析套接字路径", sock_path_error());
	}
	if (pi_socket_is_insecure(sock)) dief(1, "无法连接守护进程", "套接字不属于当前用户或权限过宽");
	int fd = pi_connect_unix(sock, err, sizeof(err));
	if (fd >= 0) {
		int32_t code = 0;
		if (serve_on(fd, argc, argv, cwd, &code) == 0) {
			if (code < 0) return 1;
			return (int)code;
		}
		exec_real(argc, argv);
		return 127;
	}
	(void)spawn_daemon_background(err, sizeof(err));
	exec_real(argc, argv);
	return 127;
}

/* The daemon is on by default: it turns a short command's start into a round trip
 * instead of a full CLI boot. PI_DAEMON=0 (or false/off/no) opts out. */
static int daemon_enabled(void) {
	const char *value = getenv("PI_DAEMON");
	if (value && value[0]) return pi_is_truthy_env(value);
	return 1;
}

int main(int argc, char **argv) {
	/* A daemon that exits mid-handshake must not kill this process with SIGPIPE;
	 * the write path already uses MSG_NOSIGNAL, this covers everything else. */
	signal(SIGPIPE, SIG_IGN);
	if (argc >= 2 && strcmp(argv[1], "daemon") == 0) return cmd_daemon(argc, argv);

	if (pi_args_are_version_only(argc, argv) && cwd_is_usable()) {
		fputs(PI_VERSION "\n", stdout);
		return 0;
	}

	if (daemon_enabled()) return run_via_daemon(argc, argv);
	exec_real(argc, argv);
	return 127;
}
