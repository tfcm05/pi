#ifndef PI_PROTOCOL_H
#define PI_PROTOCOL_H

#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

#define PI_DAEMON_MAGIC 0x31494450u /* PDI1 */
#define PI_DAEMON_PROTO 3u

#define PI_OP_RUN 1u
#define PI_OP_STOP 2u
#define PI_OP_PING 3u
#define PI_OP_INTERRUPT 4u
#define PI_OP_WINCH 5u
#define PI_OP_ACK 6u  /* final answer to a client connection; payload is the 4-byte code */
#define PI_OP_EXIT 7u /* worker finished a run: control-channel event, no payload */

/* Reply exit codes below zero are protocol results, never a process exit status. */
#define PI_REPLY_BUSY (-3)          /* daemon is serving another request */
#define PI_REPLY_STOP_DEFERRED (-4) /* stop takes effect after the current run */

#define PI_SOCK_NAME "daemon.sock"
#define PI_LOCK_NAME "daemon.lock"

#define PI_SPAWN_TIMEOUT_MS_DEFAULT 15000
#define PI_MAX_PAYLOAD (16u * 1024u * 1024u)
#define PI_PATH_MAX 4096

/* A frame carries the three stdio descriptors, then the relayed client connection. */
#define PI_MAX_FRAME_FDS 4
/* The client writes its register within microseconds of connecting: this only bounds stalled peers. */
/* A client that connects but never finishes its frame must not stall the
 * single-threaded accept loop for longer than this. */
#define PI_CLIENT_READ_TIMEOUT_MS 250

typedef struct {
	uint32_t op;
	/* Encoded cwd/argv/env of a RUN, opaque to the supervisor that relays it. */
	unsigned char *payload;
	size_t payload_len;
	int stdin_fd;
	int stdout_fd;
	int stderr_fd;
	int client_fd;
} pi_frame;

typedef struct {
	uint32_t op;
	char *cwd;
	uint32_t argc;
	char **argv;
	uint32_t envc;
	char **envp;
	int stdin_fd;
	int stdout_fd;
	int stderr_fd;
	int client_fd;
} pi_request;

void pi_frame_init(pi_frame *frame);
void pi_frame_free(pi_frame *frame);

void pi_request_init(pi_request *req);
void pi_request_free(pi_request *req);

/* 1 for 1/true/yes (any case), else 0. Matches isTruthyEnvFlag. */
int pi_is_truthy_env(const char *value);

/* 1 when argc>=2 and every argv[1..] is --version or -v. */
int pi_args_are_version_only(int argc, char **argv);

/*
 * Socket / dir paths. PI_DAEMON_SOCK overrides the default and must be an
 * absolute path whose parent is not "/" or ".". Returns 0 or -1.
 */
int pi_daemon_sock_path(char *buf, size_t buflen);

/** Directory holding one instance's socket and lock: dirname(sock). */
int pi_dir_from_sock_path(const char *sock, char *buf, size_t buflen);
int pi_daemon_dir_path(char *buf, size_t buflen);

int pi_prepare_daemon_dir(char *err, size_t errlen);
int pi_check_socket_perm(const char *path, char *err, size_t errlen);
/* 1 when an existing socket must not be used (wrong owner or group/other access). */
int pi_socket_is_insecure(const char *path);

/* Returns a listen fd, or -1. Path is bound 0600 in a 0700 directory. */
int pi_listen_unix(const char *path, char *err, size_t errlen);
int pi_connect_unix(const char *path, char *err, size_t errlen);

/* RUN payload: cwd, argv, env. The supervisor relays it without decoding. */
int pi_payload_build(const pi_request *req, unsigned char **out, size_t *out_len, char *err, size_t errlen);
int pi_payload_parse(const unsigned char *payload, size_t len, pi_request *req, char *err, size_t errlen);

/* Header plus optional payload plus every non-negative fd, in field order. */
int pi_frame_send(int fd, const pi_frame *frame, char *err, size_t errlen);
/* timeout_ms < 0 waits forever. Returns 0, -1 on error, or -2 on timeout or a
 * clean EOF before any frame byte. Received fds are stored in frame fields. */
int pi_frame_recv(int fd, int timeout_ms, pi_frame *frame, char *err, size_t errlen);

/* Client side: one RUN with stdio, or a bare op. */
int pi_send_run(int fd, const pi_request *req, char *err, size_t errlen);
int pi_send_op(int fd, uint32_t op, char *err, size_t errlen);

/* Supervisor side: accept one client and read its frame. frame->client_fd is the
 * accepted connection. timeout_ms < 0 waits forever; -2 means no client arrived. */
int pi_accept_frame(int listen_fd, int timeout_ms, pi_frame *frame, char *err, size_t errlen);

/*
 * Worker side. Poll the in-flight client connection. Returns 1 if an interrupt
 * frame arrived, 2 if the peer closed, 3 if a window-change frame arrived, -2 on
 * timeout, or -1 on error.
 */
/* timeout_ms < 0 waits forever. Returns 0, -1 on error, or -2 on timeout or a
 * clean EOF before any frame byte. */
int pi_recv_work(int fd, int timeout_ms, pi_request *req, char *err, size_t errlen);

/* A final answer to a client connection: op PI_OP_ACK with a 4-byte code payload. */
int pi_send_reply(int fd, int32_t code, char *err, size_t errlen);
int pi_recv_reply(int fd, int32_t *code, char *err, size_t errlen);
/* Read one frame from a control channel and hand back its op. Returns 0, -2 when
 * nothing is available within timeout_ms, -3 when the peer closed. */
int pi_recv_op(int fd, int timeout_ms, uint32_t *op, char *err, size_t errlen);
/* The pid on the other end of a connected socket. */
int pi_peer_pid(int fd, pid_t *pid, char *err, size_t errlen);

/* Exclusive flock on the daemon dir lock file. Returns lock fd or -1. */
int pi_lock_daemon(const char *dir, char *err, size_t errlen);
int pi_unlock_daemon(int lock_fd);

void pi_close_fd(int *fd);

/* Shared by the stub and the supervisor so each helper exists once. */
int64_t pi_now_ms(void);
int pi_path_is_elf(const char *path);
/* Strict base-10 parse of a whole string, falling back when out of [min, max]. */
int pi_parse_int(const char *raw, int fallback, int min, int max);

#endif
