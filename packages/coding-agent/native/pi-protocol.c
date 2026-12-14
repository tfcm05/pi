#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "pi-protocol.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

void pi_request_init(pi_request *req) {
	memset(req, 0, sizeof(*req));
	req->stdin_fd = -1;
	req->stdout_fd = -1;
	req->stderr_fd = -1;
	req->client_fd = -1;
}

void pi_close_fd(int *fd) {
	if (fd && *fd >= 0) {
		close(*fd);
		*fd = -1;
	}
}

int64_t pi_now_ms(void) {
	struct timespec ts;
	if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
	return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int pi_path_is_elf(const char *path) {
	int fd = open(path, O_RDONLY | O_CLOEXEC);
	if (fd < 0) return 0;
	unsigned char magic[4];
	ssize_t n = read(fd, magic, 4);
	close(fd);
	return n == 4 && magic[0] == 0x7f && magic[1] == 'E' && magic[2] == 'L' && magic[3] == 'F';
}

int pi_parse_int(const char *raw, int fallback, int min, int max) {
	if (!raw || !raw[0]) return fallback;
	char *end = NULL;
	long n = strtol(raw, &end, 10);
	if (end == raw || *end != '\0' || n < min || n > max) return fallback;
	return (int)n;
}

void pi_request_free(pi_request *req) {
	if (!req) return;
	free(req->cwd);
	if (req->argv) {
		for (uint32_t i = 0; i < req->argc; i++) free(req->argv[i]);
		free(req->argv);
	}
	if (req->envp) {
		for (uint32_t i = 0; i < req->envc; i++) free(req->envp[i]);
		free(req->envp);
	}
	pi_close_fd(&req->stdin_fd);
	pi_close_fd(&req->stdout_fd);
	pi_close_fd(&req->stderr_fd);
	pi_close_fd(&req->client_fd);
	pi_request_init(req);
}

int pi_is_truthy_env(const char *value) {
	if (!value || !value[0]) return 0;
	if (strcmp(value, "1") == 0) return 1;
	char buf[8];
	size_t n = 0;
	for (const char *p = value; *p && n < sizeof(buf) - 1; p++) {
		buf[n++] = (char)tolower((unsigned char)*p);
	}
	buf[n] = '\0';
	if (*value && value[n] != '\0') return 0;
	return strcmp(buf, "true") == 0 || strcmp(buf, "yes") == 0;
}

int pi_args_are_version_only(int argc, char **argv) {
	if (argc < 2) return 0;
	for (int i = 1; i < argc; i++) {
		if (strcmp(argv[i], "--version") != 0 && strcmp(argv[i], "-v") != 0) return 0;
	}
	return 1;
}

static int set_err(char *err, size_t errlen, const char *msg) {
	if (err && errlen) snprintf(err, errlen, "%s", msg);
	return -1;
}

static int set_errf(char *err, size_t errlen, const char *prefix, const char *path) {
	if (err && errlen) {
		if (path) snprintf(err, errlen, "%s: %s: %s", prefix, path, strerror(errno));
		else snprintf(err, errlen, "%s: %s", prefix, strerror(errno));
	}
	return -1;
}

static int path_join(char *buf, size_t buflen, const char *dir, const char *name) {
	int n = snprintf(buf, buflen, "%s/%s", dir, name);
	if (n < 0 || (size_t)n >= buflen) {
		errno = ENAMETOOLONG;
		return -1;
	}
	return 0;
}

static int is_absolute_path(const char *path) {
	return path && path[0] == '/';
}

/* Copy dirname of an absolute path. Rejects missing parent, trailing slash, or "/". */
static int dir_from_abs_path(const char *path, char *buf, size_t buflen) {
	if (!is_absolute_path(path)) {
		errno = EINVAL;
		return -1;
	}
	size_t len = strlen(path);
	if (len == 0 || path[len - 1] == '/') {
		errno = EINVAL;
		return -1;
	}
	const char *slash = strrchr(path, '/');
	if (!slash || slash == path) {
		errno = EINVAL;
		return -1;
	}
	size_t dirlen = (size_t)(slash - path);
	if (dirlen + 1 > buflen) {
		errno = ENAMETOOLONG;
		return -1;
	}
	memcpy(buf, path, dirlen);
	buf[dirlen] = '\0';
	if (strcmp(buf, "/") == 0 || strcmp(buf, ".") == 0) {
		errno = EINVAL;
		return -1;
	}
	return 0;
}

static int parent_path(const char *path, char *buf, size_t buflen) {
	if (!is_absolute_path(path)) {
		errno = EINVAL;
		return -1;
	}
	size_t len = strlen(path);
	while (len > 1 && path[len - 1] == '/') len--;
	if (len == 1) {
		if (buflen < 2) {
			errno = ENAMETOOLONG;
			return -1;
		}
		memcpy(buf, "/", 2);
		return 0;
	}
	const char *slash = path + len;
	while (slash > path && slash[-1] != '/') slash--;
	if (slash <= path + 1) {
		if (buflen < 2) {
			errno = ENAMETOOLONG;
			return -1;
		}
		memcpy(buf, "/", 2);
		return 0;
	}
	size_t dirlen = (size_t)((slash - 1) - path);
	if (dirlen + 1 > buflen) {
		errno = ENAMETOOLONG;
		return -1;
	}
	memcpy(buf, path, dirlen);
	buf[dirlen] = '\0';
	return 0;
}

int pi_daemon_dir_path(char *buf, size_t buflen) {
	const char *override = getenv("PI_DAEMON_SOCK");
	if (override && override[0]) {
		return dir_from_abs_path(override, buf, buflen);
	}

	const char *runtime = getenv("XDG_RUNTIME_DIR");
	if (runtime && runtime[0]) {
		if (!is_absolute_path(runtime)) {
			errno = EINVAL;
			return -1;
		}
		int n = snprintf(buf, buflen, "%s/pi", runtime);
		if (n < 0 || (size_t)n >= buflen) {
			errno = ENAMETOOLONG;
			return -1;
		}
		return 0;
	}

	int n = snprintf(buf, buflen, "/tmp/pi-%ld", (long)getuid());
	if (n < 0 || (size_t)n >= buflen) {
		errno = ENAMETOOLONG;
		return -1;
	}
	return 0;
}

int pi_daemon_sock_path(char *buf, size_t buflen) {
	const char *override = getenv("PI_DAEMON_SOCK");
	if (override && override[0]) {
		if (!is_absolute_path(override) || override[strlen(override) - 1] == '/') {
			errno = EINVAL;
			return -1;
		}
		char dir[PI_PATH_MAX];
		if (dir_from_abs_path(override, dir, sizeof(dir)) != 0) return -1;
		if (strlen(override) + 1 > buflen) {
			errno = ENAMETOOLONG;
			return -1;
		}
		memcpy(buf, override, strlen(override) + 1);
		return 0;
	}
	char dir[PI_PATH_MAX];
	if (pi_daemon_dir_path(dir, sizeof(dir)) != 0) return -1;
	return path_join(buf, buflen, dir, PI_SOCK_NAME);
}

/* True only for the path strings "." and "/". An absolute path that happens
 * to be the process cwd is allowed; the bug we are closing is treating a
 * relative or root-level override as "." and chmod'ing cwd by accident. */
static int is_dot_or_root_path(const char *path) {
	return !path || !path[0] || strcmp(path, ".") == 0 || strcmp(path, "./") == 0 || strcmp(path, "/") == 0;
}

/*
 * strict=1: must be a user-owned, non-symlink directory that is not
 * group/other-writable (XDG_RUNTIME_DIR, leaf daemon dir).
 * strict=0: allow root ownership; group/other-writable only with the sticky bit.
 */
static int check_dir_component(const char *path, int strict, char *err, size_t errlen) {
	struct stat st;
	if (lstat(path, &st) != 0) return set_errf(err, errlen, "cannot stat path component", path);
	if (S_ISLNK(st.st_mode)) return set_err(err, errlen, "path component is a symlink");
	if (!S_ISDIR(st.st_mode)) return set_err(err, errlen, "path component is not a directory");
	if (strict) {
		if (st.st_uid != getuid()) return set_err(err, errlen, "directory is not owned by the current user");
		if (st.st_mode & 0022) return set_err(err, errlen, "directory is group- or other-writable");
	} else {
		if (st.st_uid != getuid() && st.st_uid != 0) {
			return set_err(err, errlen, "path component is not owned by the current user or root");
		}
		if ((st.st_mode & 0022) && !(st.st_mode & S_ISVTX)) {
			return set_err(err, errlen, "path component is group- or other-writable without the sticky bit");
		}
	}
	return 0;
}

static int walk_existing_parents(const char *dir, char *err, size_t errlen) {
	char cur[PI_PATH_MAX];
	if (strlen(dir) >= sizeof(cur)) return set_err(err, errlen, "daemon directory path too long");
	memcpy(cur, dir, strlen(dir) + 1);

	const char *runtime = getenv("PI_DAEMON_SOCK") && getenv("PI_DAEMON_SOCK")[0] ? NULL : getenv("XDG_RUNTIME_DIR");
	char xdg[PI_PATH_MAX];
	xdg[0] = '\0';
	if (runtime && runtime[0]) {
		if (!is_absolute_path(runtime) || strlen(runtime) >= sizeof(xdg)) {
			return set_err(err, errlen, "XDG_RUNTIME_DIR must be an absolute path");
		}
		memcpy(xdg, runtime, strlen(runtime) + 1);
		/* Drop trailing slashes except the root. */
		size_t n = strlen(xdg);
		while (n > 1 && xdg[n - 1] == '/') {
			xdg[--n] = '\0';
		}
		if (check_dir_component(xdg, 1, err, errlen) != 0) return -1;
	}

	for (;;) {
		struct stat st;
		if (lstat(cur, &st) == 0) {
			int strict = (strcmp(cur, dir) == 0);
			if (xdg[0] && strcmp(cur, xdg) == 0) strict = 1;
			if (check_dir_component(cur, strict, err, errlen) != 0) return -1;
		} else if (errno != ENOENT) {
			return set_errf(err, errlen, "cannot stat path component", cur);
		}

		if (strcmp(cur, "/") == 0) break;
		char parent[PI_PATH_MAX];
		if (parent_path(cur, parent, sizeof(parent)) != 0) return set_err(err, errlen, "cannot resolve parent directory");
		if (strcmp(parent, cur) == 0) break;
		memcpy(cur, parent, strlen(parent) + 1);
	}
	return 0;
}

static int mkdir_parents_0700(const char *dir, char *err, size_t errlen) {
	if (!is_absolute_path(dir) || strcmp(dir, "/") == 0 || strcmp(dir, ".") == 0) {
		return set_err(err, errlen, "daemon directory must be an absolute path and not /");
	}
	if (walk_existing_parents(dir, err, errlen) != 0) return -1;

	char tmp[PI_PATH_MAX];
	size_t len = strlen(dir);
	if (len == 0 || len >= sizeof(tmp)) return set_err(err, errlen, "daemon directory path too long");
	memcpy(tmp, dir, len + 1);

	for (char *p = tmp + 1; *p; p++) {
		if (*p != '/') continue;
		*p = '\0';
		if (mkdir(tmp, 0700) == 0) {
			if (!is_dot_or_root_path(tmp) && chmod(tmp, 0700) != 0) {
				return set_errf(err, errlen, "cannot chmod directory", tmp);
			}
		} else if (errno != EEXIST) {
			return set_errf(err, errlen, "cannot create directory", tmp);
		} else if (check_dir_component(tmp, 0, err, errlen) != 0) {
			return -1;
		}
		*p = '/';
	}
	int created = 0;
	if (mkdir(tmp, 0700) == 0) {
		created = 1;
	} else if (errno != EEXIST) {
		return set_errf(err, errlen, "cannot create directory", tmp);
	}

	struct stat st;
	if (lstat(dir, &st) != 0) return set_errf(err, errlen, "cannot stat directory", dir);
	if (S_ISLNK(st.st_mode)) return set_err(err, errlen, "daemon directory is a symlink");
	if (!S_ISDIR(st.st_mode)) return set_err(err, errlen, "daemon path exists and is not a directory");
	if (st.st_uid != getuid()) return set_err(err, errlen, "daemon directory is not owned by the current user");
	if (is_dot_or_root_path(dir)) return set_err(err, errlen, "refusing to use the current directory or / as the daemon directory");
	if (created) {
		if (chmod(dir, 0700) != 0) return set_errf(err, errlen, "cannot chmod directory", dir);
	} else if ((st.st_mode & 0777) != 0700) {
		/* Create-only: a directory the user already owns is never modified. An
		 * inherited 0755 $HOME used as PI_DAEMON_SOCK's parent must not be
		 * tightened to 0700 behind the user's back, so this is an error instead. */
		return set_err(err, errlen, "daemon directory must have mode 0700 (it is not ours to change)");
	}
	return 0;
}

int pi_prepare_daemon_dir(char *err, size_t errlen) {
	char dir[PI_PATH_MAX];
	if (pi_daemon_dir_path(dir, sizeof(dir)) != 0) {
		if (errno == EINVAL) return set_err(err, errlen, "PI_DAEMON_SOCK must be an absolute path whose parent is not /");
		return set_errf(err, errlen, "cannot resolve daemon directory", NULL);
	}
	return mkdir_parents_0700(dir, err, errlen);
}

/* The single rule for trusting a socket that already exists on disk. */
static const char *socket_defect(const struct stat *st) {
	if (!S_ISSOCK(st->st_mode)) return "path exists and is not a Unix socket";
	if (st->st_uid != getuid()) return "socket is not owned by the current user";
	if (st->st_mode & 0077) return "socket is accessible by group or other";
	return NULL;
}

int pi_check_socket_perm(const char *path, char *err, size_t errlen) {
	struct stat st;
	if (lstat(path, &st) != 0) return set_errf(err, errlen, "cannot stat socket", path);
	const char *defect = socket_defect(&st);
	if (defect) return set_err(err, errlen, defect);
	return 0;
}

int pi_socket_is_insecure(const char *path) {
	struct stat st;
	if (lstat(path, &st) != 0) return 0; /* nothing to distrust yet */
	if (!S_ISSOCK(st.st_mode)) return 0; /* connect reports this without spawning */
	return socket_defect(&st) != NULL;
}

static int check_peercred(int fd, char *err, size_t errlen) {
	struct ucred cred;
	socklen_t len = sizeof(cred);
	memset(&cred, 0, sizeof(cred));
	if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0) {
		return set_errf(err, errlen, "cannot get peer credentials", NULL);
	}
	if (cred.uid != getuid()) return set_err(err, errlen, "peer is not the current user");
	return 0;
}

static int fill_addr(struct sockaddr_un *addr, const char *path, char *err, size_t errlen) {
	memset(addr, 0, sizeof(*addr));
	addr->sun_family = AF_UNIX;
	if (strlen(path) >= sizeof(addr->sun_path)) return set_err(err, errlen, "socket path is too long");
	memcpy(addr->sun_path, path, strlen(path) + 1);
	return 0;
}

int pi_listen_unix(const char *path, char *err, size_t errlen) {
	if (pi_prepare_daemon_dir(err, errlen) != 0) return -1;

	struct stat st;
	if (lstat(path, &st) == 0) {
		if (!S_ISSOCK(st.st_mode)) return set_err(err, errlen, "cannot bind: path exists and is not a socket");
		if (st.st_uid != getuid()) return set_err(err, errlen, "cannot bind: socket is not owned by the current user");
		int live = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
		if (live < 0) return set_errf(err, errlen, "socket", NULL);
		struct sockaddr_un live_addr;
		if (fill_addr(&live_addr, path, err, errlen) != 0) {
			close(live);
			return -1;
		}
		int connected = connect(live, (struct sockaddr *)&live_addr, sizeof(live_addr));
		int saved = errno;
		close(live);
		if (connected == 0) {
			if (st.st_mode & 0077) return set_err(err, errlen, "cannot bind: socket is accessible by group or other");
			return set_err(err, errlen, "cannot bind: daemon socket is already in use");
		}
		if (saved != ECONNREFUSED && saved != ECONNRESET && saved != ENOENT) {
			errno = saved;
			return set_errf(err, errlen, "cannot probe existing socket", path);
		}
		if (unlink(path) != 0 && errno != ENOENT) return set_errf(err, errlen, "cannot remove stale socket", path);
	} else if (errno != ENOENT) {
		return set_errf(err, errlen, "cannot stat socket", path);
	}

	int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
	if (fd < 0) return set_errf(err, errlen, "socket", NULL);

	struct sockaddr_un addr;
	if (fill_addr(&addr, path, err, errlen) != 0) {
		close(fd);
		return -1;
	}
	if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
		set_errf(err, errlen, "bind", path);
		close(fd);
		return -1;
	}
	if (chmod(path, 0600) != 0) {
		set_errf(err, errlen, "chmod socket", path);
		unlink(path);
		close(fd);
		return -1;
	}
	if (listen(fd, 16) != 0) {
		set_errf(err, errlen, "listen", path);
		unlink(path);
		close(fd);
		return -1;
	}
	return fd;
}

int pi_connect_unix(const char *path, char *err, size_t errlen) {
	if (pi_check_socket_perm(path, err, errlen) != 0) return -1;

	int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd < 0) return set_errf(err, errlen, "socket", NULL);

	struct sockaddr_un addr;
	if (fill_addr(&addr, path, err, errlen) != 0) {
		close(fd);
		return -1;
	}
	if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
		int saved = errno;
		close(fd);
		errno = saved;
		return set_errf(err, errlen, "connect", path);
	}
	if (check_peercred(fd, err, errlen) != 0) {
		close(fd);
		return -1;
	}
	return fd;
}

/* Socket writes must not raise SIGPIPE: a peer that already closed has to
 * surface as EPIPE, otherwise the default action kills the client mid-command
 * (exit 141) when the daemon exits between its connect and its write. */
static int send_all(int fd, const void *buf, size_t len) {
	const char *p = buf;
	while (len > 0) {
		ssize_t n = send(fd, p, len, MSG_NOSIGNAL);
		if (n < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		p += n;
		len -= (size_t)n;
	}
	return 0;
}

static int read_remaining(int fd, unsigned char *buf, size_t len, size_t *offset, int flags) {
	while (*offset < len) {
		ssize_t n = recv(fd, buf + *offset, len - *offset, flags);
		if (n < 0) {
			if (errno == EINTR) continue;
			if (errno == EAGAIN || errno == EWOULDBLOCK) return -2;
			return -1;
		}
		if (n == 0) {
			errno = ECONNRESET;
			return -1;
		}
		*offset += (size_t)n;
	}
	return 0;
}

static void put_u32(unsigned char *p, uint32_t v) {
	p[0] = (unsigned char)(v & 0xffu);
	p[1] = (unsigned char)((v >> 8) & 0xffu);
	p[2] = (unsigned char)((v >> 16) & 0xffu);
	p[3] = (unsigned char)((v >> 24) & 0xffu);
}

static uint32_t get_u32(const unsigned char *p) {
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static void put_i32(unsigned char *p, int32_t v) {
	put_u32(p, (uint32_t)v);
}

static int32_t get_i32(const unsigned char *p) {
	return (int32_t)get_u32(p);
}

static int append_u32(unsigned char **buf, size_t *len, size_t *cap, uint32_t v) {
	if (*len + 4 > *cap) {
		size_t ncap = *cap ? *cap * 2 : 256;
		while (*len + 4 > ncap) ncap *= 2;
		unsigned char *nbuf = realloc(*buf, ncap);
		if (!nbuf) return -1;
		*buf = nbuf;
		*cap = ncap;
	}
	put_u32(*buf + *len, v);
	*len += 4;
	return 0;
}

static int append_bytes(unsigned char **buf, size_t *len, size_t *cap, const void *data, size_t n) {
	if (*len + n > *cap) {
		size_t ncap = *cap ? *cap * 2 : 256;
		while (*len + n > ncap) ncap *= 2;
		unsigned char *nbuf = realloc(*buf, ncap);
		if (!nbuf) return -1;
		*buf = nbuf;
		*cap = ncap;
	}
	if (n) memcpy(*buf + *len, data, n);
	*len += n;
	return 0;
}

static int append_str(unsigned char **buf, size_t *len, size_t *cap, const char *s) {
	size_t n = s ? strlen(s) : 0;
	if (append_u32(buf, len, cap, (uint32_t)n) != 0) return -1;
	return append_bytes(buf, len, cap, s ? s : "", n);
}

static int read_u32_from(const unsigned char **p, const unsigned char *end, uint32_t *out) {
	if ((size_t)(end - *p) < 4) return -1;
	*out = get_u32(*p);
	*p += 4;
	return 0;
}

static int read_str_from(const unsigned char **p, const unsigned char *end, char **out) {
	uint32_t n = 0;
	if (read_u32_from(p, end, &n) != 0) return -1;
	if ((size_t)(end - *p) < n) return -1;
	char *s = malloc(n + 1);
	if (!s) return -1;
	if (n) memcpy(s, *p, n);
	s[n] = '\0';
	*p += n;
	*out = s;
	return 0;
}

/* Poll for readability: 0 ready, -1 error, -2 timeout or hangup. */
static int poll_fd(int fd, int timeout_ms, char *err, size_t errlen) {
	struct pollfd pfd = { .fd = fd, .events = POLLIN };
	int pr;
	do {
		pr = poll(&pfd, 1, timeout_ms);
	} while (pr < 0 && errno == EINTR);
	if (pr < 0) return set_errf(err, errlen, "poll", NULL);
	if (pr == 0) {
		if (err && errlen) err[0] = '\0';
		errno = EAGAIN;
		return -2;
	}
	if ((pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) && !(pfd.revents & POLLIN)) {
		if (err && errlen) err[0] = '\0';
		errno = EAGAIN;
		return -2;
	}
	return 0;
}

static void close_fd_list(const int *fds, int nfd) {
	for (int i = 0; i < nfd; i++) close(fds[i]);
}

void pi_frame_init(pi_frame *frame) {
	memset(frame, 0, sizeof(*frame));
	frame->stdin_fd = -1;
	frame->stdout_fd = -1;
	frame->stderr_fd = -1;
	frame->client_fd = -1;
}

void pi_frame_free(pi_frame *frame) {
	if (!frame) return;
	free(frame->payload);
	pi_close_fd(&frame->stdin_fd);
	pi_close_fd(&frame->stdout_fd);
	pi_close_fd(&frame->stderr_fd);
	pi_close_fd(&frame->client_fd);
	pi_frame_init(frame);
}

int pi_payload_build(const pi_request *req, unsigned char **out, size_t *out_len, char *err, size_t errlen) {
	unsigned char *buf = NULL;
	size_t len = 0, cap = 0;
	*out = NULL;
	*out_len = 0;
	if (append_str(&buf, &len, &cap, req->cwd ? req->cwd : "") != 0 ||
	    append_u32(&buf, &len, &cap, req->argc) != 0) {
		free(buf);
		return set_err(err, errlen, "out of memory");
	}
	for (uint32_t i = 0; i < req->argc; i++) {
		if (append_str(&buf, &len, &cap, req->argv ? req->argv[i] : "") != 0) {
			free(buf);
			return set_err(err, errlen, "out of memory");
		}
	}
	if (append_u32(&buf, &len, &cap, req->envc) != 0) {
		free(buf);
		return set_err(err, errlen, "out of memory");
	}
	for (uint32_t i = 0; i < req->envc; i++) {
		if (append_str(&buf, &len, &cap, req->envp ? req->envp[i] : "") != 0) {
			free(buf);
			return set_err(err, errlen, "out of memory");
		}
	}
	if (len > PI_MAX_PAYLOAD) {
		free(buf);
		return set_err(err, errlen, "run payload is too large");
	}
	*out = buf;
	*out_len = len;
	return 0;
}

int pi_payload_parse(const unsigned char *payload, size_t len, pi_request *req, char *err, size_t errlen) {
	const unsigned char *p = payload;
	const unsigned char *end = payload + len;
	uint32_t argc = 0, envc = 0;
	if (read_str_from(&p, end, &req->cwd) != 0) return set_err(err, errlen, "truncated run cwd");
	if (read_u32_from(&p, end, &argc) != 0) return set_err(err, errlen, "truncated run argc");
	req->argc = argc;
	if (argc > 0) {
		req->argv = calloc(argc, sizeof(char *));
		if (!req->argv) return set_err(err, errlen, "out of memory");
		for (uint32_t i = 0; i < argc; i++) {
			if (read_str_from(&p, end, &req->argv[i]) != 0) return set_err(err, errlen, "truncated run argv");
		}
	}
	if (read_u32_from(&p, end, &envc) != 0) return set_err(err, errlen, "truncated run envc");
	req->envc = envc;
	if (envc > 0) {
		req->envp = calloc(envc, sizeof(char *));
		if (!req->envp) return set_err(err, errlen, "out of memory");
		for (uint32_t i = 0; i < envc; i++) {
			if (read_str_from(&p, end, &req->envp[i]) != 0) return set_err(err, errlen, "truncated run env");
		}
	}
	if (p != end) return set_err(err, errlen, "run payload has trailing bytes");
	return 0;
}

int pi_frame_send(int fd, const pi_frame *frame, char *err, size_t errlen) {
	if (frame->payload_len > 0 && !frame->payload) return set_err(err, errlen, "frame payload is missing");
	if (frame->payload_len > PI_MAX_PAYLOAD) return set_err(err, errlen, "frame payload is too large");

	const int declared[PI_MAX_FRAME_FDS] = { frame->stdin_fd, frame->stdout_fd, frame->stderr_fd, frame->client_fd };
	int fds[PI_MAX_FRAME_FDS];
	int nfd = 0;
	int hole = 0;
	for (int i = 0; i < PI_MAX_FRAME_FDS; i++) {
		if (declared[i] < 0) {
			hole = 1;
			continue;
		}
		if (hole) return set_err(err, errlen, "frame fds must be stdin, stdout, stderr, then client");
		fds[nfd++] = declared[i];
	}

	unsigned char header[16];
	put_u32(header + 0, (uint32_t)frame->payload_len);
	put_u32(header + 4, PI_DAEMON_MAGIC);
	put_u32(header + 8, PI_DAEMON_PROTO);
	put_u32(header + 12, frame->op);

	struct msghdr msg;
	memset(&msg, 0, sizeof(msg));
	struct iovec iov = { .iov_base = header, .iov_len = sizeof(header) };
	msg.msg_iov = &iov;
	msg.msg_iovlen = 1;
	unsigned char cmsgbuf[CMSG_SPACE(sizeof(int) * PI_MAX_FRAME_FDS)];
	if (nfd > 0) {
		memset(cmsgbuf, 0, sizeof(cmsgbuf));
		msg.msg_control = cmsgbuf;
		msg.msg_controllen = CMSG_SPACE(sizeof(int) * (size_t)nfd);
		struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
		cmsg->cmsg_level = SOL_SOCKET;
		cmsg->cmsg_type = SCM_RIGHTS;
		cmsg->cmsg_len = CMSG_LEN(sizeof(int) * (size_t)nfd);
		memcpy(CMSG_DATA(cmsg), fds, sizeof(int) * (size_t)nfd);
	}

	ssize_t n;
	do {
		n = sendmsg(fd, &msg, 0);
	} while (n < 0 && errno == EINTR);
	if (n < 0) return set_errf(err, errlen, "sendmsg", NULL);
	if ((size_t)n < sizeof(header) && send_all(fd, header + n, sizeof(header) - (size_t)n) != 0) {
		return set_err(err, errlen, "write frame header");
	}
	if (frame->payload_len > 0 && send_all(fd, frame->payload, frame->payload_len) != 0) {
		return set_err(err, errlen, "write frame payload");
	}
	return 0;
}

/* Only the initial recvmsg takes ownership of SCM_RIGHTS. Never read ahead
 * into the interrupt or window-change frames that belong to the worker. */
static int recv_first(int fd, pi_frame_reader *reader, int flags, char *err, size_t errlen) {
	pi_frame *frame = &reader->frame;
	pi_frame_init(frame);
	unsigned char cmsgbuf[CMSG_SPACE(sizeof(int) * PI_MAX_FRAME_FDS)];
	memset(cmsgbuf, 0, sizeof(cmsgbuf));
	struct iovec iov = { .iov_base = reader->header, .iov_len = sizeof(reader->header) };
	struct msghdr msg;
	memset(&msg, 0, sizeof(msg));
	msg.msg_iov = &iov;
	msg.msg_iovlen = 1;
	msg.msg_control = cmsgbuf;
	msg.msg_controllen = sizeof(cmsgbuf);

	ssize_t n;
	do {
		n = recvmsg(fd, &msg, MSG_CMSG_CLOEXEC | flags);
	} while (n < 0 && errno == EINTR);
	if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return -2;
	if (n < 0) return set_errf(err, errlen, "recvmsg", NULL);
	if (n == 0) {
		if (err && errlen) err[0] = '\0';
		errno = EAGAIN;
		return -3; /* clean EOF before any frame byte */
	}

	int fds[PI_MAX_FRAME_FDS];
	int nfd = 0;
	for (struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg); cmsg; cmsg = CMSG_NXTHDR(&msg, cmsg)) {
		if (cmsg->cmsg_level != SOL_SOCKET || cmsg->cmsg_type != SCM_RIGHTS) continue;
		int got = (int)((cmsg->cmsg_len - CMSG_LEN(0)) / sizeof(int));
		int *data = (int *)CMSG_DATA(cmsg);
		for (int i = 0; i < got; i++) {
			if (nfd < PI_MAX_FRAME_FDS) fds[nfd++] = data[i];
			else close(data[i]);
		}
	}
	if (msg.msg_flags & MSG_CTRUNC) {
		close_fd_list(fds, nfd);
		return set_err(err, errlen, "truncated fd message");
	}
	reader->header_read = (size_t)n;
	if (nfd > 0) frame->stdin_fd = fds[0];
	if (nfd > 1) frame->stdout_fd = fds[1];
	if (nfd > 2) frame->stderr_fd = fds[2];
	if (nfd > 3) frame->client_fd = fds[3];
	return 0;
}

static int read_frame(int fd, pi_frame_reader *reader, int from_client, char *err, size_t errlen) {
	const int flags = from_client ? MSG_DONTWAIT : 0;
	pi_frame *frame = &reader->frame;
	if (!reader->header_read) {
		int rc = recv_first(fd, reader, flags, err, errlen);
		if (rc != 0) return rc;
	}
	if (!frame->payload) {
		unsigned char *header = reader->header;
		int rc = read_remaining(fd, header, sizeof(reader->header), &reader->header_read, flags);
		if (rc != 0) return rc == -2 ? rc : set_err(err, errlen, "read frame header");
		if (get_u32(header + 4) != PI_DAEMON_MAGIC) return set_err(err, errlen, "invalid daemon protocol magic");
		if (get_u32(header + 8) != PI_DAEMON_PROTO) return set_err(err, errlen, "unsupported daemon protocol version");
		frame->op = get_u32(header + 12);
		frame->payload_len = get_u32(header);
		if (frame->payload_len > PI_MAX_PAYLOAD) return set_err(err, errlen, "frame payload is too large");
		if (from_client) {
			/* Reject invalid envelopes before allocating a payload for a pending client. */
			if (frame->op == PI_OP_RUN) {
				if (frame->stderr_fd < 0 || frame->client_fd >= 0) return set_err(err, errlen, "expected three stdio fds");
			} else if ((frame->op != PI_OP_PING && frame->op != PI_OP_STOP) || frame->stdin_fd >= 0 || frame->payload_len) {
				return set_err(err, errlen, "invalid daemon request");
			}
		}
		if (!frame->payload_len) {
			if (frame->op == PI_OP_RUN) return set_err(err, errlen, "run frame has no payload");
			return 0;
		}
		frame->payload = malloc(frame->payload_len);
		if (!frame->payload) return set_err(err, errlen, "out of memory");
	}
	int rc = read_remaining(fd, frame->payload, frame->payload_len, &reader->payload_read, flags);
	return rc == -1 ? set_err(err, errlen, "read frame payload") : rc;
}

int pi_frame_recv(int fd, int timeout_ms, pi_frame *frame, char *err, size_t errlen) {
	pi_frame_init(frame);
	if (timeout_ms >= 0) {
		int pr = poll_fd(fd, timeout_ms, err, errlen);
		if (pr != 0) return pr;
	}
	pi_frame_reader reader = {0};
	int rc = read_frame(fd, &reader, 0, err, errlen);
	if (rc == 0) *frame = reader.frame;
	else pi_frame_free(&reader.frame);
	return rc;
}

int pi_send_run(int fd, const pi_request *req, char *err, size_t errlen) {
	if (req->stdin_fd < 0 || req->stdout_fd < 0 || req->stderr_fd < 0) {
		return set_err(err, errlen, "run request is missing stdio fds");
	}
	pi_frame frame;
	pi_frame_init(&frame);
	frame.op = PI_OP_RUN;
	frame.stdin_fd = req->stdin_fd;
	frame.stdout_fd = req->stdout_fd;
	frame.stderr_fd = req->stderr_fd;
	if (pi_payload_build(req, &frame.payload, &frame.payload_len, err, errlen) != 0) return -1;
	int rc = pi_frame_send(fd, &frame, err, errlen);
	free(frame.payload);
	return rc;
}

int pi_send_op(int fd, uint32_t op, char *err, size_t errlen) {
	pi_frame frame;
	pi_frame_init(&frame);
	frame.op = op;
	return pi_frame_send(fd, &frame, err, errlen);
}

int pi_accept_client(int listen_fd, char *err, size_t errlen) {
	int client = accept4(listen_fd, NULL, NULL, SOCK_CLOEXEC);
	if (client < 0) return set_errf(err, errlen, "accept", NULL);
	if (check_peercred(client, err, errlen) != 0) {
		close(client);
		return -1;
	}
	return client;
}

int pi_read_client(int fd, pi_frame_reader *reader, char *err, size_t errlen) {
	int rc = read_frame(fd, reader, 1, err, errlen);
	if (rc == 0) reader->frame.client_fd = fd;
	return rc;
}

int pi_recv_op(int fd, int timeout_ms, uint32_t *op, char *err, size_t errlen) {
	pi_frame frame;
	pi_frame_init(&frame);
	int rc = pi_frame_recv(fd, timeout_ms, &frame, err, errlen);
	int out = rc;
	if (rc == 0) {
		if (op) *op = frame.op;
	} else if (rc == -2 || rc == -3) {
		out = rc;
	} else {
		out = -1;
	}
	pi_frame_free(&frame);
	return out;
}

int pi_recv_work(int fd, int timeout_ms, pi_request *req, char *err, size_t errlen) {
	pi_request_init(req);
	pi_frame frame;
	pi_frame_init(&frame);
	int rc = pi_frame_recv(fd, timeout_ms, &frame, err, errlen);
	if (rc == -3) {
		pi_frame_free(&frame);
		return set_err(err, errlen, "worker channel closed");
	}
	if (rc != 0) {
		int saved = errno;
		pi_frame_free(&frame);
		errno = saved;
		return rc;
	}

	req->op = frame.op;
	req->stdin_fd = frame.stdin_fd;
	req->stdout_fd = frame.stdout_fd;
	req->stderr_fd = frame.stderr_fd;
	req->client_fd = frame.client_fd;
	frame.stdin_fd = -1;
	frame.stdout_fd = -1;
	frame.stderr_fd = -1;
	frame.client_fd = -1;

	if (req->op == PI_OP_RUN) {
		if (req->stdin_fd < 0 || req->stdout_fd < 0 || req->stderr_fd < 0 || req->client_fd < 0) {
			rc = set_err(err, errlen, "work request did not include four fds");
		} else {
			rc = pi_payload_parse(frame.payload, frame.payload_len, req, err, errlen);
		}
	}
	free(frame.payload);
	if (rc != 0) pi_request_free(req);
	return rc;
}

int pi_send_reply(int fd, int32_t code, char *err, size_t errlen) {
	unsigned char payload[4];
	put_i32(payload, code);
	pi_frame frame;
	pi_frame_init(&frame);
	frame.op = PI_OP_ACK;
	frame.payload = payload;
	frame.payload_len = sizeof(payload);
	int rc = pi_frame_send(fd, &frame, err, errlen);
	frame.payload = NULL; /* stack buffer */
	return rc;
}

int pi_recv_reply(int fd, int32_t *code, char *err, size_t errlen) {
	pi_frame frame;
	pi_frame_init(&frame);
	int rc = pi_frame_recv(fd, -1, &frame, err, errlen);
	if (rc != 0) {
		pi_frame_free(&frame);
		if (rc == -3) return set_errf(err, errlen, "read reply", NULL);
		if (rc == -2) return set_err(err, errlen, "daemon sent no reply");
		return rc;
	}
	if (frame.op != PI_OP_ACK) {
		pi_frame_free(&frame);
		return set_err(err, errlen, "unexpected daemon reply");
	}
	if (code) *code = frame.payload_len == 4 ? get_i32(frame.payload) : 0;
	pi_frame_free(&frame);
	return 0;
}

int pi_peer_pid(int fd, pid_t *pid, char *err, size_t errlen) {
	struct ucred cred;
	socklen_t len = sizeof(cred);
	if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0) {
		return set_errf(err, errlen, "peer credentials", NULL);
	}
	if (pid) *pid = cred.pid;
	return 0;
}

static int dir_file(const char *dir, const char *name, char *buf, size_t buflen) {
	return path_join(buf, buflen, dir, name);
}

int pi_lock_daemon(const char *dir, char *err, size_t errlen) {
	char path[PI_PATH_MAX];
	if (dir_file(dir, PI_LOCK_NAME, path, sizeof(path)) != 0) return set_err(err, errlen, "lock path too long");
	int fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
	if (fd < 0) return set_errf(err, errlen, "open lock", path);
	if (fchmod(fd, 0600) != 0) {
		set_errf(err, errlen, "chmod lock", path);
		close(fd);
		return -1;
	}
	while (flock(fd, LOCK_EX) != 0) {
		if (errno == EINTR) continue;
		set_errf(err, errlen, "lock", path);
		close(fd);
		return -1;
	}
	return fd;
}

int pi_unlock_daemon(int lock_fd) {
	if (lock_fd >= 0) {
		flock(lock_fd, LOCK_UN);
		close(lock_fd);
	}
	return 0;
}
