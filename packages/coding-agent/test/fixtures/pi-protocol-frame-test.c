#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "pi-protocol.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* A 1 MiB environment entry must survive the run payload codec byte for byte,
 * and a payload with trailing bytes must be rejected. */

int main(void) {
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
