#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "../../native/pi-protocol.h"

#include <assert.h>
#include <endian.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

/* Fragment both parts of a RUN. The worker must still receive the rights and
 * the following control frame on its own connection. */
static void fragmented_request(void) {
	int pair[2];
	assert(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
	char err[256];
	pi_frame_reader reader = {0};
	assert(pi_read_client(pair[1], &reader, err, sizeof(err)) == -2);
	uint32_t header[] = { htole32(4), htole32(PI_DAEMON_MAGIC), htole32(PI_DAEMON_PROTO), htole32(PI_OP_RUN) };
	struct iovec iov = { .iov_base = header, .iov_len = 1 };
	int fd = open("/dev/null", O_RDWR);
	assert(fd >= 0);
	int rights[] = { fd, fd, fd };
	unsigned char control[CMSG_SPACE(sizeof(rights))] = {0};
	struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof(control) };
	struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
	cmsg->cmsg_level = SOL_SOCKET;
	cmsg->cmsg_type = SCM_RIGHTS;
	cmsg->cmsg_len = CMSG_LEN(sizeof(rights));
	memcpy(CMSG_DATA(cmsg), rights, sizeof(rights));
	assert(sendmsg(pair[0], &msg, 0) == 1);
	close(fd);
	assert(pi_read_client(pair[1], &reader, err, sizeof(err)) == -2);
	assert(write(pair[0], (unsigned char *)header + 1, sizeof(header) - 1) == 15);
	assert(write(pair[0], "ab", 2) == 2);
	assert(pi_read_client(pair[1], &reader, err, sizeof(err)) == -2);
	assert(write(pair[0], "cd", 2) == 2);
	assert(pi_send_op(pair[0], PI_OP_INTERRUPT, err, sizeof(err)) == 0);
	assert(pi_read_client(pair[1], &reader, err, sizeof(err)) == 0);
	pi_frame *frame = &reader.frame;
	assert(frame->client_fd == pair[1] && frame->op == PI_OP_RUN);
	assert(frame->payload_len == 4 && memcmp(frame->payload, "abcd", 4) == 0);
	int received[] = { frame->stdin_fd, frame->stdout_fd, frame->stderr_fd };
	for (int i = 0; i < 3; i++) assert(fcntl(received[i], F_GETFD) == FD_CLOEXEC);
	uint32_t op = 0;
	assert(pi_recv_op(frame->client_fd, 0, &op, err, sizeof(err)) == 0 && op == PI_OP_INTERRUPT);
	pi_frame_free(frame);
	for (int i = 0; i < 3; i++) assert(fcntl(received[i], F_GETFD) == -1);
	close(pair[0]);
}

/* A 1 MiB environment entry must survive the run payload codec byte for byte,
 * and a payload with trailing bytes must be rejected. */

int main(void) {
	fragmented_request();
	const size_t big_len = 1024 * 1024;
	char *big = malloc(big_len + 1);
	char *env_entry = malloc(big_len + 16);
	if (!big || !env_entry) {
		fprintf(stderr, "out of memory\n");
		return 1;
	}
	memset(big, 'x', big_len);
	big[big_len] = '\0';
	memcpy(env_entry, "PI_TEST_FOO=", 12);
	memcpy(env_entry + 12, big, big_len + 1);

	char *envp[] = { env_entry };
	char *args[] = { (char *)"large-env" };
	pi_request req;
	pi_request_init(&req);
	req.op = PI_OP_RUN;
	req.cwd = (char *)"/tmp/cwd";
	req.argc = 1;
	req.argv = args;
	req.envc = 1;
	req.envp = envp;

	char err[512];
	unsigned char *payload = NULL;
	size_t len = 0;
	if (pi_payload_build(&req, &payload, &len, err, sizeof(err)) != 0) {
		fprintf(stderr, "build: %s\n", err);
		return 1;
	}

	pi_request got;
	pi_request_init(&got);
	if (pi_payload_parse(payload, len, &got, err, sizeof(err)) != 0) {
		fprintf(stderr, "parse: %s\n", err);
		free(payload);
		return 1;
	}

	unsigned char *longer = malloc(len + 1);
	if (!longer) {
		fprintf(stderr, "out of memory\n");
		return 1;
	}
	memcpy(longer, payload, len);
	longer[len] = 0;
	pi_request trailing;
	pi_request_init(&trailing);
	int rc = 0;
	if (!got.cwd || strcmp(got.cwd, "/tmp/cwd") != 0) {
		fprintf(stderr, "cwd mismatch\n");
		rc = 1;
	} else if (got.argc != 1 || !got.argv || strcmp(got.argv[0], "large-env") != 0) {
		fprintf(stderr, "argv mismatch\n");
		rc = 1;
	} else if (got.envc != 1 || !got.envp || strncmp(got.envp[0], "PI_TEST_FOO=", 12) != 0) {
		fprintf(stderr, "env missing\n");
		rc = 1;
	} else if (strlen(got.envp[0] + 12) != big_len) {
		fprintf(stderr, "env length %zu, expected %zu\n", strlen(got.envp[0] + 12), big_len);
		rc = 1;
	} else if (pi_payload_parse(longer, len + 1, &trailing, err, sizeof(err)) == 0) {
		fprintf(stderr, "trailing payload bytes were accepted\n");
		rc = 1;
	}

	pi_request_free(&trailing);
	pi_request_free(&got);
	free(longer);
	free(payload);
	free(env_entry);
	free(big);
	return rc;
}
